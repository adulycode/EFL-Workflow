import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { PrismaClient, Role } from '@prisma/client';
import { Socket } from 'socket.io';

const prisma = new PrismaClient();

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  isActive: boolean;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

const SESSION_COOKIE_NAME = 'efl_session';
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const USER_CACHE_TTL_MS = 30 * 1000; // 30 seconds

const getSessionSecret = (): string =>
  process.env.SESSION_SECRET ||
  process.env.SSO_SHARED_SECRET ||
  'super-secret-jwt-key-for-efl-sso-change-in-production-123456789';

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input: string): string {
  let base64 = input.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4) {
    base64 += '=';
  }
  return Buffer.from(base64, 'base64').toString('utf8');
}

export function parseCookies(cookieHeader?: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;

  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

export function signSessionToken(user: { id: string; email: string; role: string }): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const payload = base64UrlEncode(
    JSON.stringify({
      id: user.id,
      email: user.email,
      role: user.role,
      iat: now,
      exp: now + SESSION_TTL_SECONDS
    })
  );
  const signature = base64UrlEncode(
    crypto.createHmac('sha256', getSessionSecret()).update(`${header}.${payload}`).digest()
  );
  return `${header}.${payload}.${signature}`;
}

export function verifySessionToken(
  token: string
): { id: string; email: string; role: string; exp: number } | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const [headerB64, payloadB64, signatureB64] = parts;
    const expectedSig = crypto
      .createHmac('sha256', getSessionSecret())
      .update(`${headerB64}.${payloadB64}`)
      .digest();

    let sigBase64 = signatureB64.replace(/-/g, '+').replace(/_/g, '/');
    while (sigBase64.length % 4) sigBase64 += '=';
    const actualSig = Buffer.from(sigBase64, 'base64');

    if (
      expectedSig.length !== actualSig.length ||
      !crypto.timingSafeEqual(expectedSig, actualSig)
    ) {
      return null;
    }

    const payload = JSON.parse(base64UrlDecode(payloadB64));
    if (!payload?.id || !payload?.exp) return null;
    if (Math.floor(Date.now() / 1000) > payload.exp) return null;

    return payload;
  } catch {
    return null;
  }
}

export function setSessionCookie(req: Request, res: Response, token: string): void {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SECONDS}`
  ];
  if (isHttps) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(req: Request, res: Response): void {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isHttps) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

// Fast 30-second in-memory cache so session verification adds zero noticeable DB latency
const userCache = new Map<string, { user: AuthUser; expiresAt: number }>();

export function invalidateUserCache(userId?: string): void {
  if (userId) {
    userCache.delete(userId);
  } else {
    userCache.clear();
  }
}

async function resolveActiveUser(token: string): Promise<AuthUser | null> {
  const payload = verifySessionToken(token);
  if (!payload) return null;

  const now = Date.now();
  const cached = userCache.get(payload.id);
  if (cached && cached.expiresAt > now) {
    return cached.user.isActive ? cached.user : null;
  }

  const user = await prisma.user.findUnique({
    where: { id: payload.id },
    select: {
      id: true,
      email: true,
      name: true,
      role: true,
      isActive: true
    }
  });

  if (!user) return null;

  if (userCache.size > 500) {
    userCache.clear();
  }
  userCache.set(user.id, { user, expiresAt: now + USER_CACHE_TTL_MS });

  return user.isActive ? user : null;
}

function extractToken(req: Request): string | null {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[SESSION_COOKIE_NAME]) {
    return cookies[SESSION_COOKIE_NAME];
  }
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return null;
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const token = extractToken(req);
    if (!token) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const user = await resolveActiveUser(token);
    if (!user) {
      return res.status(401).json({ error: 'Invalid or expired session' });
    }

    req.user = user;
    next();
  } catch (err: any) {
    console.error('[Auth Middleware Error]:', err.message);
    return res.status(401).json({ error: 'Authentication failed' });
  }
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.user || req.user.role !== 'ADMIN') {
    return res.status(403).json({ error: 'Admin privileges required' });
  }
  next();
}

export async function socketAuthMiddleware(socket: Socket, next: (err?: Error) => void) {
  try {
    const cookies = parseCookies(socket.handshake.headers.cookie);
    const token =
      cookies[SESSION_COOKIE_NAME] ||
      (typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : null);

    if (!token) {
      return next(new Error('Unauthorized'));
    }

    const user = await resolveActiveUser(token);
    if (!user) {
      return next(new Error('Unauthorized'));
    }

    (socket as any).user = user;
    next();
  } catch {
    next(new Error('Unauthorized'));
  }
}

export function createRateLimiter(options: {
  windowMs: number;
  max: number;
  message?: string;
  skip?: (req: Request) => boolean;
}) {
  const hits = new Map<string, { count: number; resetAt: number }>();

  // Periodic cleanup to prevent unbounded memory growth
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (entry.resetAt <= now) {
        hits.delete(key);
      }
    }
  }, Math.max(options.windowMs, 60000));
  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }

  return (req: Request, res: Response, next: NextFunction) => {
    if (options.skip && options.skip(req)) {
      return next();
    }

    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const entry = hits.get(ip);

    if (!entry || entry.resetAt <= now) {
      hits.set(ip, { count: 1, resetAt: now + options.windowMs });
      return next();
    }

    entry.count++;
    if (entry.count > options.max) {
      return res.status(429).json({
        error: options.message || 'Too many requests, please try again later.'
      });
    }

    next();
  };
}
