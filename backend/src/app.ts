import fs from 'fs';
import path from 'path';
import express, { Request, Response, NextFunction } from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { config } from './config';
import { authenticate } from './core/auth';
import { errorHandler, AppError } from './core/http';
import { authRouter } from './modules/auth';
import { organizationRouter } from './modules/organization';
import { employeeRouter } from './modules/employees';
import { attendanceRouter, deviceRouter } from './modules/attendance';
import { schedulingRouter } from './modules/scheduling';
import { leaveRouter } from './modules/leave';
import { payrollRouter } from './modules/payroll';
import { aiRouter } from './modules/ai';
import { adminRouter } from './modules/admin';
import { selfRouter } from './modules/selfService';
import { settingsRouter } from './modules/settings';
import { recruitmentRouter } from './modules/recruitment';
import { trainingRouter } from './modules/training';
import { safetyRouter } from './modules/safety';
import { productivityRouter } from './modules/productivity';
import { performanceRouter } from './modules/performance';
import { contractorRouter } from './modules/contractors';
import { queryOne } from './db/pool';

/** Fixed-window limiter kept in memory: enough for a single LAN server, no extra dependency. */
function rateLimit(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, _res: Response, next: NextFunction) => {
    const key = req.ip || 'unknown';
    const now = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < now) {
      hits.set(key, { n: 1, reset: now + windowMs });
      if (hits.size > 10000) hits.clear();
      return next();
    }
    if (++h.n > max) return next(new AppError(429, 'RATE_LIMITED', 'Too many attempts. Wait a minute and try again.'));
    next();
  };
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"], // MUI/emotion injects style tags
          imgSrc: ["'self'", 'data:', 'blob:'],
          fontSrc: ["'self'", 'data:'],
          connectSrc: ["'self'", 'ws:', 'wss:'],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          upgradeInsecureRequests: null as any, // LAN deployments often run plain HTTP
        },
      },
      hsts: false,
    }),
  );
  app.use(express.json({ limit: '6mb' }));
  app.use(cookieParser());

  const api = express.Router();
  api.get('/health', async (_req, res) => {
    let db = false;
    try { db = !!(await queryOne('SELECT 1 AS ok')); } catch { db = false; }
    res.status(db ? 200 : 503).json({ ok: db, time: new Date().toISOString() });
  });
  api.use('/auth/login', rateLimit(20, 60000));
  api.use('/auth/mfa/verify', rateLimit(20, 60000));
  api.use('/auth', authRouter);
  api.use(deviceRouter); // device credentials, not user sessions
  api.use(authenticate);
  for (const r of [organizationRouter, employeeRouter, attendanceRouter, schedulingRouter, leaveRouter, payrollRouter, aiRouter,
    adminRouter, selfRouter, settingsRouter, recruitmentRouter, trainingRouter, safetyRouter, productivityRouter, performanceRouter, contractorRouter]) {
    // Record ids in paths must be positive integers; anything else is a 404, never a database error.
    for (const name of ['id', 'employeeId', 'detailId']) {
      r.param(name, (_req, _res, next, value) => (/^[1-9]\d{0,9}$/.test(String(value)) ? next() : next(new AppError(404, 'NOT_FOUND', 'Record not found'))));
    }
    api.use(r);
  }
  api.use((_req, _res, next) => next(new AppError(404, 'NOT_FOUND', 'No such API endpoint')));
  app.use('/api/v1', api);

  // Frontend: the statically exported Next.js app, served from disk (no CDN, NFR-OFF-002).
  if (fs.existsSync(config.frontendDir)) {
    app.use(express.static(config.frontendDir, { extensions: ['html'], index: 'index.html', maxAge: '1h' }));
    app.use((req, res, next) => {
      if (req.method !== 'GET') return next();
      const notFoundPage = path.join(config.frontendDir, '404.html');
      if (fs.existsSync(notFoundPage)) return res.status(404).sendFile(notFoundPage);
      next();
    });
  } else {
    app.get('/', (_req, res) => {
      res.type('text').send('ILWMS API is running. Build the frontend (cd frontend && npm run build) to serve the web app here.');
    });
  }
  app.use(errorHandler);
  return app;
}
