import { PartialType } from '@nestjs/mapped-types';
import { CreateEmployeeDto } from './create-employee.dto';

/**
 * PATCH /admin/employees/:id — every create field is optional, including
 * `hireDate` (AUTH-RRHH-01: a hire date captured wrong, or a person who already
 * worked there before being registered, must be correctable; past dates OK).
 */
export class UpdateEmployeeDto extends PartialType(CreateEmployeeDto) {}
