import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { SHIELD_ENGINE } from '../../shield.constants';
import type { ShieldEngine } from '../../shield.engine';
import type { AnyRequest, AnyResponse } from '../../shield.types';
import { IpUtil } from '../../utils/ip.util';
import { AdminRequestValidator } from '../validators/admin-request.validator';
import {
  ADMIN_COOKIE_NAME,
  ADMIN_CSRF_HEADER,
  ENV_SECRET,
  LOGIN_LOCK_MS,
  LOGIN_MAX_FAILURES,
  SESSION_TTL_MS,
} from '../constants/admin.constants';
import type { AdminCredentials, AdminPageState } from '../interfaces';
import { AdminHttpUtil } from '../utils/admin-http.util';
import { AdminEnvValidator } from '../validators/admin-env.validator';

@Injectable()
export class AdminAuthService {
  private readonly secret = process.env[ENV_SECRET]?.trim() || randomBytes(32);

  constructor(@Inject(SHIELD_ENGINE) private readonly engine: ShieldEngine) {}

  async pageState(req: AnyRequest): Promise<AdminPageState> {
    if (!AdminEnvValidator.isEnabled()) return 'disabled';
    if (!AdminEnvValidator.credentials()) return 'misconfigured';
    return await this.hasValidSession(req) ? 'dashboard' : 'login';
  }

  async assertApiAccess(req: AnyRequest): Promise<void> {
    const state = await this.pageState(req);
    if (state === 'disabled') throw new NotFoundException();
    if (state === 'misconfigured') {
      throw new ServiceUnavailableException(
        `Admin credentials are not configured: set ${AdminEnvValidator.missing().join(' and ')}`,
      );
    }
    if (state === 'login') throw new UnauthorizedException('Login required');
    if (this.isMutation(req) && AdminHttpUtil.header(req, ADMIN_CSRF_HEADER) !== '1') {
      throw new ForbiddenException('Missing CSRF header');
    }
  }

  async login(req: AnyRequest, res: AnyResponse, body: unknown): Promise<void> {
    if (!AdminEnvValidator.isEnabled()) throw new NotFoundException();
    const credentials = AdminEnvValidator.credentials();
    if (!credentials) {
      throw new ServiceUnavailableException(
        `Admin credentials are not configured: set ${AdminEnvValidator.missing().join(' and ')}`,
      );
    }

    const key = `shield:admin:login:${IpUtil.tracker(this.engine.resolveIp(req))}`;
    const storage = this.engine.getStorage();
    const { username, password } = this.parseLogin(body);
    // Reserve the attempt atomically before verification so concurrent requests share the cap.
    const { count } = await storage.increment(key, LOGIN_LOCK_MS);
    if (count > LOGIN_MAX_FAILURES) {
      throw new HttpException('Too many login attempts, try again later', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (!this.matches(credentials, username, password)) throw new UnauthorizedException('Invalid credentials');
    await storage.delete(key);

    const expiresAt = Date.now() + SESSION_TTL_MS;
    const version = randomBytes(24).toString('hex');
    await storage.set('shield:admin:session:' + version, String(expiresAt), SESSION_TTL_MS);
    const payload = `${expiresAt}.${version}`;
    const value = `${payload}.${this.sign(payload)}`;
    AdminHttpUtil.setHeader(res, 'Set-Cookie', this.cookie(req, value, SESSION_TTL_MS / 1000));
  }

  async logout(req: AnyRequest, res: AnyResponse): Promise<void> {
    const version = AdminHttpUtil.readCookie(req, ADMIN_COOKIE_NAME)?.split('.')[1];
    if (version) await this.engine.getStorage().delete('shield:admin:session:' + version);
    AdminHttpUtil.setHeader(res, 'Set-Cookie', this.cookie(req, '', 0));
  }

  private async hasValidSession(req: AnyRequest): Promise<boolean> {
    const parts = AdminHttpUtil.readCookie(req, ADMIN_COOKIE_NAME)?.split('.');
    if (parts?.length !== 3) return false;
    const [expiresAt, version, signature] = parts;
    if (!(Number(expiresAt) > Date.now())) return false;
    if (!this.safeEqual(signature, this.sign(`${expiresAt}.${version}`))) return false;
    return await this.engine.getStorage().get('shield:admin:session:' + version) === expiresAt;
  }

  private cookie(req: AnyRequest, value: string, maxAgeSec: number): string {
    const parts = [
      `${ADMIN_COOKIE_NAME}=${value}`,
      `Path=${AdminRequestValidator.mountPath(req)}`,
      `Max-Age=${maxAgeSec}`,
      'HttpOnly',
      'SameSite=Strict',
    ];
    if (AdminHttpUtil.isSecure(req)) parts.push('Secure');
    return parts.join('; ');
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.secret).update(payload).digest('hex');
  }

  private matches(credentials: AdminCredentials, username: string, password: string): boolean {
    const userOk = this.safeEqual(username, credentials.user);
    const passwordOk = this.safeEqual(password, credentials.password);
    return userOk && passwordOk;
  }

  private safeEqual(a: string, b: string): boolean {
    const left = createHash('sha256').update(a).digest();
    const right = createHash('sha256').update(b).digest();
    return timingSafeEqual(left, right);
  }

  private parseLogin(body: unknown): { username: string; password: string } {
    const input = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    if (typeof input.username !== 'string' || typeof input.password !== 'string') {
      throw new BadRequestException('username and password are required');
    }
    return { username: input.username, password: input.password };
  }

  private isMutation(req: AnyRequest): boolean {
    const method = (req.method ?? 'GET').toUpperCase();
    return method !== 'GET' && method !== 'HEAD';
  }
}
