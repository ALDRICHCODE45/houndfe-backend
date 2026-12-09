/**
 * bulk-selling / T1 — HTTP errors of the conversion and presentation routes,
 * in the `{ statusCode, code, message, … }` envelope of the barcode routes
 * (product-barcode.service.ts). Extra fields ride at the top level.
 */
import {
  BadRequestException,
  ConflictException,
  HttpStatus,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

export function productNotFound(): NotFoundException {
  return new NotFoundException({
    statusCode: HttpStatus.NOT_FOUND,
    code: 'PRODUCT_NOT_FOUND',
    message: 'Product not found',
  });
}

export function presentationNotFound(): NotFoundException {
  return new NotFoundException({
    statusCode: HttpStatus.NOT_FOUND,
    code: 'PRESENTATION_NOT_FOUND',
    message: 'Presentation not found',
  });
}

export function variantNotFound(): NotFoundException {
  return new NotFoundException({
    statusCode: HttpStatus.NOT_FOUND,
    code: 'VARIANT_NOT_FOUND',
    message: 'Variant not found',
  });
}

export function unprocessable(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): UnprocessableEntityException {
  return new UnprocessableEntityException({
    statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
    code,
    message,
    ...extra,
  });
}

export function conflict(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): ConflictException {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    code,
    message,
    ...extra,
  });
}

export function badRequest(
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): BadRequestException {
  return new BadRequestException({
    statusCode: HttpStatus.BAD_REQUEST,
    code,
    message,
    ...extra,
  });
}
