/**
 * FilesController - HTTP Adapter (Driver Port) for File Storage.
 *
 * Translates HTTP requests to FilesService calls.
 * Handles: file upload, retrieval, deletion with multipart support.
 */
import {
  Controller,
  Post,
  Get,
  Delete,
  Param,
  ParseUUIDPipe,
  HttpCode,
  HttpStatus,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { RequirePermissions } from '../auth/authorization/decorators/require-permissions.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { FilesService } from './files.service';

/**
 * MIME allowlist for the generic `POST /files/upload` (AUTH-RRHH-04): CVs and
 * employee photos — PDF, Word and common images. `POST /files` stays image-only.
 */
export const GENERIC_UPLOAD_ALLOWED_MIMES = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
];

@Controller('files')
@UseGuards(JwtAuthGuard, TenantContextGuard, PermissionsGuard)
export class FilesController {
  constructor(private readonly filesService: FilesService) {}

  /**
   * POST /files - Upload a file
   */
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(['create', 'File'])
  @UseInterceptors(FileInterceptor('file'))
  async upload(
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.filesService.uploadAndRegister({
      buffer: file.buffer,
      mimeType: file.mimetype,
      originalName: file.originalname,
      uploadedBy: user.userId,
    });
  }

  /**
   * POST /files/upload - Generic upload (CV / photo) used by the employee
   * screens (AUTH-RRHH-04). Multipart field `file`; returns the FileObject
   * (`id` is what the caller stores as `cvFileId` / `photoFileId`).
   */
  @Post('upload')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(['create', 'File'])
  @UseInterceptors(FileInterceptor('file'))
  async uploadGeneric(
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    if (!file) {
      throw new BadRequestException({
        code: 'FILE_REQUIRED',
        message: 'Selecciona un archivo para subir.',
      });
    }
    return this.filesService.uploadAndRegister({
      buffer: file.buffer,
      mimeType: file.mimetype,
      originalName: file.originalname,
      uploadedBy: user.userId,
      allowedMimeTypes: GENERIC_UPLOAD_ALLOWED_MIMES,
    });
  }

  /**
   * GET /files/:id - Get file metadata by ID
   */
  @Get(':id')
  @RequirePermissions(['read', 'File'])
  async findById(@Param('id', ParseUUIDPipe) id: string) {
    return this.filesService.findById(id);
  }

  /**
   * DELETE /files/:id - Delete file (remote + DB)
   */
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(['delete', 'File'])
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.filesService.delete(id);
  }
}
