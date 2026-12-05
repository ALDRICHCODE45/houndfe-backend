import { IsUUID } from 'class-validator';
import { MembershipRolesDto } from './membership-roles';

export class CreateMembershipDto extends MembershipRolesDto {
  @IsUUID()
  userId!: string;
}
