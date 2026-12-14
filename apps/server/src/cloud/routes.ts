import { z } from 'zod';
import {
  CLOUD_TARGETS,
  cloudEnableSchema,
  cloudSettingsSchema,
  icloudAnswerSchema,
  icloudLoginSchema,
  onedriveFinishSchema,
} from '@mornihosting/shared';
import { actorOf, requireAdmin, requireAuth } from '../auth/context.js';
import type { Api, AppContext } from '../context.js';
import { HTTP_ACCEPTED, HTTP_NO_CONTENT } from '../lib/http-status.js';
import type { ServerService } from '../servers/service.js';
import type { CloudService } from './service.js';

/** Signing in sends passwords and codes to Microsoft/Apple: a few tries a minute are plenty. */
const LOGIN_TRIES_PER_MINUTE = 5;
const loginLimit = { rateLimit: { max: LOGIN_TRIES_PER_MINUTE, timeWindow: '1 minute' } };

const targetParams = z.object({ target: z.enum(CLOUD_TARGETS) });
const uploadParams = z.object({ uploadId: z.coerce.number().int().positive() });
const serverUploadParams = z.object({ id: z.string().min(1), uploadId: z.coerce.number().int().positive() });
const idParams = z.object({ id: z.string().min(1) });

export function registerCloudRoutes(
  app: Api,
  ctx: AppContext,
  servers: ServerService,
  cloud: CloudService,
): void {
  const allowBackups = (request: Parameters<typeof requireAuth>[0], serverId: string): void => {
    ctx.access.assert(requireAuth(request).user, serverId, 'backups');
    servers.row(serverId);
  };

  app.get('/api/cloud', async (request) => {
    requireAdmin(request);
    return cloud.status();
  });

  app.put('/api/cloud/settings', { schema: { body: cloudSettingsSchema } }, async (request) => {
    requireAdmin(request);
    return cloud.updateSettings(request.body, actorOf(request));
  });

  app.put(
    '/api/cloud/:target',
    { schema: { params: targetParams, body: cloudEnableSchema } },
    async (request) => {
      requireAdmin(request);
      return cloud.setEnabled(request.params.target, request.body.enabled, actorOf(request));
    },
  );

  app.delete('/api/cloud/:target', { schema: { params: targetParams } }, async (request, reply) => {
    requireAdmin(request);
    cloud.disconnect(request.params.target, actorOf(request));
    return reply.code(HTTP_NO_CONTENT).send();
  });

  app.post('/api/cloud/onedrive/login', { config: loginLimit }, async (request) => {
    requireAdmin(request);
    return { url: await cloud.onedriveStart() };
  });

  app.post(
    '/api/cloud/onedrive/finish',
    { schema: { body: onedriveFinishSchema }, config: loginLimit },
    async (request) => {
      requireAdmin(request);
      return cloud.onedriveFinish(request.body.url, actorOf(request));
    },
  );

  app.post(
    '/api/cloud/icloud/login',
    { schema: { body: icloudLoginSchema }, config: loginLimit },
    async (request) => {
      requireAdmin(request);
      const question = await cloud.icloudStart(request.body.appleId, request.body.password, actorOf(request));
      return { question };
    },
  );

  app.post(
    '/api/cloud/icloud/answer',
    { schema: { body: icloudAnswerSchema }, config: loginLimit },
    async (request) => {
      requireAdmin(request);
      return { question: await cloud.icloudAnswer(request.body.answer, actorOf(request)) };
    },
  );

  app.post(
    '/api/cloud/uploads/:uploadId/retry',
    { schema: { params: uploadParams } },
    async (request, reply) => {
      allowBackups(request, cloud.serverOf(request.params.uploadId));
      cloud.retry(request.params.uploadId);
      return reply.code(HTTP_NO_CONTENT).send();
    },
  );

  app.get('/api/servers/:id/backups/cloud', { schema: { params: idParams } }, async (request) => {
    allowBackups(request, request.params.id);
    return { backups: cloud.cloudOnly(request.params.id) };
  });

  app.post(
    '/api/servers/:id/backups/cloud/:uploadId/fetch',
    { schema: { params: serverUploadParams } },
    async (request, reply) => {
      allowBackups(request, request.params.id);
      cloud.fetchBack(request.params.id, request.params.uploadId, actorOf(request));
      return reply.code(HTTP_ACCEPTED).send();
    },
  );
}
