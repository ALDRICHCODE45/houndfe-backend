/**
 * AUTH-RRHH-04 — HTTP contract for POST /files/upload.
 *
 * The CV panel (and the employees handoff doc) upload through the generic
 * `POST /files/upload` (multipart field `file`) and read `{ id }` back, then
 * PATCH the employee with `cvFileId`. The route did not exist (404).
 *
 * In-memory Nest app + Supertest. Guards are replaced by allow-all doubles
 * that attach a principal; FilesService is mocked. No DB, no storage.
 */
import { INestApplication, type CanActivate } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import {
  FilesController,
  GENERIC_UPLOAD_ALLOWED_MIMES,
} from './files.controller';
import { FilesService } from './files.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { PERMISSIONS_KEY } from '../auth/authorization/decorators/require-permissions.decorator';

const allowWithUser: CanActivate = {
  canActivate: (ctx) => {
    const req = ctx.switchToHttp().getRequest<{ user?: unknown }>();
    req.user = {
      userId: 'user-hr',
      email: 'hr@test.com',
      tenantId: 't-1',
      tenantSlug: 't',
      isSuperAdmin: false,
    };
    return true;
  },
};
const allow: CanActivate = { canActivate: () => true };

describe('FilesController HTTP — POST /files/upload (AUTH-RRHH-04)', () => {
  let app: INestApplication;
  const uploadAndRegister = jest.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [FilesController],
      providers: [
        {
          provide: FilesService,
          useValue: {
            uploadAndRegister,
            findById: jest.fn(),
            delete: jest.fn(),
          },
        },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(allowWithUser)
      .overrideGuard(TenantContextGuard)
      .useValue(allow)
      .overrideGuard(PermissionsGuard)
      .useValue(allow)
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    uploadAndRegister.mockReset();
    uploadAndRegister.mockResolvedValue({
      id: 'file-cv-1',
      storageKey: 'orphan/x.pdf',
      url: 'https://spaces.example.com/orphan/x.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 9,
    });
  });

  it('accepts a PDF CV and returns { id } (201)', async () => {
    const res = await request(app.getHttpServer())
      .post('/files/upload')
      .attach('file', Buffer.from('%PDF-1.4\n'), {
        filename: 'cv.pdf',
        contentType: 'application/pdf',
      })
      .expect(201);

    expect((res.body as { id: string }).id).toBe('file-cv-1');
    expect(uploadAndRegister).toHaveBeenCalledWith(
      expect.objectContaining({
        mimeType: 'application/pdf',
        originalName: 'cv.pdf',
        uploadedBy: 'user-hr',
        allowedMimeTypes: GENERIC_UPLOAD_ALLOWED_MIMES,
      }),
    );
  });

  it('allows PDF, Word and images; requires create:File', () => {
    expect(GENERIC_UPLOAD_ALLOWED_MIMES).toEqual(
      expect.arrayContaining([
        'application/pdf',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'image/jpeg',
        'image/png',
        'image/webp',
      ]),
    );
    const handler = Object.getOwnPropertyDescriptor(
      FilesController.prototype,
      'uploadGeneric',
    )?.value as object;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toEqual([
      ['create', 'File'],
    ]);
  });

  it('rejects a request without a file with 400 (not a 500)', async () => {
    await request(app.getHttpServer()).post('/files/upload').expect(400);
    expect(uploadAndRegister).not.toHaveBeenCalled();
  });

  it('keeps POST /files image-only (no allowlist override)', async () => {
    await request(app.getHttpServer())
      .post('/files')
      .attach('file', Buffer.from('img'), {
        filename: 'a.png',
        contentType: 'image/png',
      })
      .expect(201);
    const [input] = uploadAndRegister.mock.calls[0] as [
      { allowedMimeTypes?: string[] },
    ];
    expect(input.allowedMimeTypes).toBeUndefined();
  });
});
