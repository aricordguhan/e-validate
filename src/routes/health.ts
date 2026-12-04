import { Router } from 'express';
import { SERVICE_NAME, type HealthResponse } from '../shared/index.js';

export const healthRouter = Router();

healthRouter.get('/health', (_req, res) => {
  const body: HealthResponse = { status: 'ok', service: SERVICE_NAME, time: new Date().toISOString() };
  res.json(body);
});
