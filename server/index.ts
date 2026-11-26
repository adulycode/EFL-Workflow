import 'dotenv/config';
import express from 'express';
import http from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import compression from 'compression';
import path from 'path';
import fs from 'fs';
import dotenv from 'dotenv';

import authRouter from './routes/auth';
import workspacesRouter from './routes/workspaces';
import boardsRouter, { runAutoArchiveSweep } from './routes/boards';
import cardsRouter from './routes/cards';
import notificationsRouter from './routes/notifications';
import usersRouter from './routes/users';
import settingsRouter from './routes/settings';
import inboundEmailRouter from './routes/inboundEmail';
import utilsRouter from './routes/utils';
import { getDriveFileStream } from './services/googleDrive';
import { requireAuth, socketAuthMiddleware, createRateLimiter } from './middleware/auth';

dotenv.config();

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Strict CORS Allowlist
const allowedOrigins = new Set([
  'https://trello.eflworkspace.com',
  'https://eflworkspace.com',
  'http://localhost:5173',
  'http://localhost:3010',
  ...(process.env.APP_URL ? [process.env.APP_URL] : [])
]);

const corsOriginValidator = (origin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
  if (!origin || allowedOrigins.has(origin)) {
    return callback(null, true);
  }
  return callback(null, false);
};

// Stealth & Anti-Indexing Hardening
app.use((req, res, next) => {
  res.removeHeader('X-Powered-By');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet, noimageindex');
  next();
});

app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send('User-agent: *\nDisallow: /\n');
});

const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: corsOriginValidator,
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    credentials: true
  }
});

// Enforce authenticated sessions on Socket.IO connections
io.use(socketAuthMiddleware);

// Attach socket.io instance to express app
app.set('io', io);

// HTTP Response Compression (Gzip / Deflate for fast payload transfer)
app.use(compression());

app.use(cors({ origin: corsOriginValidator, credentials: true }));
// Increased body limit to 15MB for image attachments
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// Static directory for uploaded files fallback (with XSS/nosniff hardening)
const uploadsDir = path.resolve(process.cwd(), 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}
app.use(
  '/uploads',
  express.static(uploadsDir, {
    maxAge: '7d',
    immutable: true,
    setHeaders: (res, filePath) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (/\.(html|htm|svg|js|mjs)$/i.test(filePath)) {
        res.setHeader('Content-Disposition', 'attachment');
      }
    }
  })
);

// Google Drive streaming proxy endpoint (protected with requireAuth)
app.get('/api/drive/files/:fileId', requireAuth, async (req, res) => {
  try {
    const fileId = Array.isArray(req.params.fileId) ? req.params.fileId[0] : req.params.fileId;
    const fileData = await getDriveFileStream(fileId);
    if (!fileData) {
      return res.status(404).json({ error: 'File not found in Google Drive' });
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', fileData.mimeType);
    if (fileData.size) {
      res.setHeader('Content-Length', fileData.size);
    }
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');

    const forceAttachment = req.query.download === 'true' || /html|svg|javascript/i.test(fileData.mimeType || '');
    if (forceAttachment) {
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fileData.name)}"`);
    }

    fileData.stream.pipe(res);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Prevent caching of all API endpoints (except drive files which have their own cache headers)
app.use('/api', (req, res, next) => {
  if (!req.path.startsWith('/drive/files')) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
});

// Rate limiters
app.use('/api/auth', createRateLimiter({ windowMs: 60_000, max: 30 }));
app.use('/api/notifications/test', createRateLimiter({ windowMs: 60_000, max: 5 }));
app.use('/api/notifications/test-email', createRateLimiter({ windowMs: 60_000, max: 5 }));
app.use(
  '/api',
  createRateLimiter({
    windowMs: 60_000,
    max: 300,
    skip: (req) => req.path.startsWith('/drive/files') || req.path.startsWith('/attachments')
  })
);

// API Routes (mount inboundEmailRouter BEFORE cardsRouter on /api/cards so magic-action tokens stay reachable)
app.use('/api/auth', authRouter);
app.use('/api/users', usersRouter);
app.use('/api/settings', settingsRouter);
app.use('/api/workspaces', workspacesRouter);
app.use('/api/boards', boardsRouter);
app.use('/api/cards', inboundEmailRouter);
app.use('/api/cards', cardsRouter);
app.use('/api/webhooks', inboundEmailRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/utils', utilsRouter);
app.use('/api/attachments', requireAuth, (req, res, next) => {
  req.url = '/attachments' + req.url;
  cardsRouter(req, res, next);
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString(), app: 'EFL-Workflow' });
});

// Real-time socket handlers
io.on('connection', (socket) => {
  console.log(`[Socket.io] Client connected: ${socket.id}`);

  socket.on('disconnect', () => {
    console.log(`[Socket.io] Client disconnected: ${socket.id}`);
  });
});

// Serve frontend static build in production with caching headers
const distPath = path.join(process.cwd(), 'dist');
app.use(
  express.static(distPath, {
    maxAge: '1y',
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      } else if (filePath.includes(path.sep + 'assets' + path.sep) || filePath.includes('/assets/')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    }
  })
);

app.get('*', (req, res) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ error: 'API route not found' });
  }
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(distPath, 'index.html'));
});

// Global error handler (never leak stack traces in production)
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[Express Unhandled Error]:', err);
  const status = err?.status || err?.statusCode || (err?.name === 'MulterError' ? 413 : 500);
  res.status(status).json({
    error: process.env.NODE_ENV === 'production' && status >= 500
      ? 'Internal server error'
      : (err?.message || 'Request failed')
  });
});

const PORT = process.env.PORT || 3010;

server.listen(PORT, () => {
  console.log(`=========================================`);
  console.log(`🚀 EFL-Workflow Server Running on Port ${PORT}`);
  console.log(`📊 Local Web UI: http://localhost:${PORT}`);
  console.log(`⚡ Multi-Workspace & Image Engine Active`);
  console.log(`🔑 Central SSO Handshake Active`);
  console.log(`=========================================`);

  // Schedule Auto-Archive sweep (30s after startup, then hourly) instead of running on every GET /api/boards
  setTimeout(() => runAutoArchiveSweep(io), 30 * 1000);
  setInterval(() => runAutoArchiveSweep(io), 60 * 60 * 1000);

  // Auto-register with EFL Central SSO
  import('./services/ssoService').then(({ registerWithCentralSSO }) => {
    registerWithCentralSSO();
  }).catch((err) => {
    console.error('[SSO Auto-Register Init Error]', err);
  });

  // Start Gmail IMAP Inbound Email Listener (Email-to-Comment Automation)
  import('./services/inboundEmailListener').then(({ startInboundEmailListener }) => {
    startInboundEmailListener(io);
  }).catch((err) => {
    console.error('[Inbound Email Listener Init Error]', err);
  });
});
