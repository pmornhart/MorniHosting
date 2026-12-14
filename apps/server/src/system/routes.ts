import { githubTokenSchema } from '@mornihosting/shared';
import { actorOf, requireAdmin, requireAuth } from '../auth/context.js';
import type { Api } from '../context.js';
import type { UpdateService } from './update.js';

const CHECKS_PER_MINUTE = 3;
const TOKEN_TRIES_PER_MINUTE = 5;

export function registerSystemRoutes(app: Api, updates: UpdateService): void {
  app.get('/api/system/update', async (request) => {
    requireAdmin(request);
    return updates.info();
  });

  // GitHub answers 60 questions an hour without a token; a few checks by hand are plenty.
  app.post(
    '/api/system/update/check',
    { config: { rateLimit: { max: CHECKS_PER_MINUTE, timeWindow: '1 minute' } } },
    async (request) => {
      requireAdmin(request);
      return updates.check();
    },
  );

  // Everyone signed in sees which version runs and what is new in it.
  app.get('/api/system/changelog', async (request) => {
    requireAuth(request);
    return updates.changelog();
  });

  // The repository is private: the token is checked with GitHub, kept sealed and handed to update.sh.
  app.put(
    '/api/system/github-token',
    {
      schema: { body: githubTokenSchema },
      config: { rateLimit: { max: TOKEN_TRIES_PER_MINUTE, timeWindow: '1 minute' } },
    },
    async (request) => {
      requireAdmin(request);
      return updates.setToken(request.body.token, actorOf(request));
    },
  );

  app.post('/api/system/update', async (request) => {
    requireAdmin(request);
    return updates.request(actorOf(request));
  });
}
