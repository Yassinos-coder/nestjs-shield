import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { AnyRequest } from '../../shield.types';
import { AdminAuthService } from '../services/admin-auth.service';

@Injectable()
export class AdminSessionGuard implements CanActivate {
  constructor(private readonly auth: AdminAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AnyRequest>();
    await this.auth.assertApiAccess(req);
    return true;
  }
}
