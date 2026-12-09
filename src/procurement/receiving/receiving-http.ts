import type { Request } from 'express';
import { ReceivingContractError } from './receiving-contract';

export function noQuery(request: Request): void {
  if (Object.keys(request.query).length)
    throw new ReceivingContractError('MALFORMED');
}
export function noBody(request: Request): void {
  if (
    request.headers['transfer-encoding'] !== undefined ||
    Number(request.headers['content-length'] ?? 0) > 0
  )
    throw new ReceivingContractError('MALFORMED');
}
export function jsonBody(request: Request): void {
  if (!request.is('application/json'))
    throw new ReceivingContractError('MALFORMED');
}
