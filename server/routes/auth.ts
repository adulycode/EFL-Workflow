import { Router } from 'express';
import { PrismaClient } from '@prisma/client';
import {
  requireAuth,
  signSessionToken,
  setSessionCookie,
  clearSessionCookie
} from '../middleware/auth';

const router = Router();
const prisma = new PrismaClient();

// Get all organization team members (authenticated)
router.get('/users', requireAuth, async (req, res) => {
  try {
    const users = await prisma.user.findMany({
      orderBy: { name: 'asc' }
    });
    res.json(users);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Get currently authenticated user profile from verified session
router.get('/me', requireAuth, async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.id }
    });
    if (!user || !user.isActive) {
      clearSessionCookie(req, res);
      return res.status(401).json({ error: 'User not found or inactive' });
    }
    res.json({ user });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Logout and clear session cookie
router.post('/logout', (req, res) => {
  clearSessionCookie(req, res);
  res.json({ success: true });
});

// ================= EFL CENTRAL SSO ENDPOINTS =================

// SSO Login & Token Exchange Endpoint
router.post('/sso-login', async (req, res) => {
  try {
    const token = req.body?.token || (req.query?.token as string);
    if (!token) {
      return res.status(400).json({ error: 'SSO Token is required' });
    }

    const { consumeSsoToken } = await import('../services/ssoService');
    const user = await consumeSsoToken(token);

    const sessionToken = signSessionToken({
      id: user.id,
      email: user.email,
      role: user.role
    });
    setSessionCookie(req, res, sessionToken);

    res.json({
      success: true,
      user
    });
  } catch (err: any) {
    console.error('[SSO Login Error]', err);
    res.status(401).json({ error: err.message || 'SSO Authentication failed' });
  }
});

// SSO Config Info Endpoint
router.get('/sso-config', async (req, res) => {
  try {
    const { SSO_CONFIG } = await import('../services/ssoService');
    res.json({
      portalUrl: SSO_CONFIG.portalUrl,
      appId: SSO_CONFIG.appId,
      appName: SSO_CONFIG.appName,
      appUrl: SSO_CONFIG.appUrl,
      availableRoles: SSO_CONFIG.availableRoles
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
