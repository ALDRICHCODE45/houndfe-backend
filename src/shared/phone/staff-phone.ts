/**
 * global-search T2 (S8) — shared entry point of the ONE staff phone
 * serializer (`toStaffPhone`): full E.164 with `read:CustomerPhone`, masked
 * `55 **** 5678` without it. The implementation stays in
 * `chatbot-requests/domain/staff-phone.ts` (unchanged, its importers keep
 * working); modules outside the chatbot inbox import it from here.
 */
export {
  toStaffPhone,
  type StaffPhoneSource,
} from '../../chatbot-requests/domain/staff-phone';
