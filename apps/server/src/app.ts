import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyError } from 'fastify';
import cookie from '@fastify/cookie';
import compress from '@fastify/compress';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import websocket from '@fastify/websocket';
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { createAuditService } from './audit/service.js';
import { createAuthHook } from './auth/hook.js';
import { registerAuditRoutes } from './audit/routes.js';
import { registerPasskeyRoutes } from './auth/passkey-routes.js';
import { registerAuthRoutes } from './auth/routes.js';
import { registerTokenRoutes } from './auth/token-routes.js';
import { createSessionStore } from './auth/sessions.js';
import type { Config } from './config.js';
import type { Api, AppContext } from './context.js';
import { openDatabase } from './db/index.js';
import { createDockerDriver } from './docker/docker-driver.js';
import type { DockerDriver } from './docker/driver.js';
import { createFakeDriver, FAKE_STEP_MS_DEFAULT } from './docker/fake-driver.js';
import { createEventBus } from './events.js';
import { createSecretBox } from './lib/crypto.js';
import { AppError } from './lib/errors.js';
import { setUserAgent } from './lib/http-client.js';
import { HTTP_BAD_REQUEST, HTTP_INTERNAL, HTTP_NOT_FOUND, HTTP_TOO_MANY } from './lib/http-status.js';
import { BYTES_PER_MB, MS_PER_HOUR, MS_PER_SECOND } from './lib/units.js';
import { registerFileRoutes } from './files/routes.js';
import { createFileService } from './files/service.js';
import { registerBackupRoutes } from './backups/routes.js';
import { createBackupService } from './backups/service.js';
import { registerCloudRoutes } from './cloud/routes.js';
import { createCloudService, type CloudService } from './cloud/service.js';
import { registerGeyserRoutes } from './geyser/routes.js';
import { createGeyserService } from './geyser/service.js';
import { createOrderService } from './orders/service.js';
import { registerVoiceChatRoutes } from './voicechat/routes.js';
import { createVoiceChatService } from './voicechat/service.js';
import { createNetworkService } from './networks/service.js';
import { registerNetworkRoutes } from './networks/routes.js';
import { registerMarketRoutes } from './market/routes.js';
import { createMarketService } from './market/service.js';
import { registerImportRoutes } from './servers/import-routes.js';
import { registerServerRoutes } from './servers/routes.js';
import { createServerService, type ServerService } from './servers/service.js';
import { registerScheduleRoutes } from './schedules/routes.js';
import { createScheduleService } from './schedules/service.js';
import { registerSettingsRoutes } from './settings/routes.js';
import { registerTransferRoutes } from './transfer/routes.js';
import { createTransferService } from './transfer/service.js';
import { createSettingsService } from './settings/service.js';
import { hostInfo, sampleHostCpu } from './system/host.js';
import { registerSystemRoutes } from './system/routes.js';
import { registerQuotaRoutes } from './quota/routes.js';
import { registerPreloadRoutes } from './preload/routes.js';
import { createPreloadService } from './preload/service.js';
import { createQuotaService } from './quota/service.js';
import { createUpdateService } from './system/update.js';
import { createAccessService } from './users/access.js';
import { registerUserRoutes } from './users/routes.js';
import { registerTeamRoutes } from './team/routes.js';
import { createPlayerDetailService } from './players/detail.js';
import { createCraftAttackService } from './craftattack/service.js';
import { registerCraftAttackRoutes } from './craftattack/routes.js';
import { registerImpressumRoutes } from './impressum/routes.js';
import { registerPlayerDetailRoutes } from './players/routes.js';
import { registerHeadRoutes } from './players/heads.js';
import { registerItemIconRoutes } from './players/item-icons.js';
import { registerWebhookRoutes } from './webhooks/routes.js';
import { createWebhookService } from './webhooks/service.js';
import { registerWebSocket } from './ws.js';
import { createNetbirdAutomation, type NetbirdAutomation } from './netbird/service.js';
import { createAddressGateway, type AddressGateway } from './gateway/service.js';
import { createWwwRedirect } from './netbird/www-redirect.js';
import { createNetbirdExit } from './netbird/exit.js';
import { createExitWatch } from './netbird/exit-watch.js';
import { createAlertService } from './alerts/service.js';
import { watchServerAlerts } from './alerts/servers.js';
import { createDnsAutomation, type DnsAutomation } from './dns/service.js';
import { registerDnsRoutes } from './dns/routes.js';
import { createHttpsGateway } from './https/gateway.js';
import { registerHttpsRoutes } from './https/routes.js';
import { registerGameArtRoutes } from './branding/game-art.js';
import { registerNetbirdRoutes } from './netbird/routes.js';
import { createMinecraftLinkService } from './minecraft/service.js';
import { registerMinecraftRoutes } from './minecraft/routes.js';
import type { Resolver } from './lib/net-guard.js';
import { createDdosService } from './ddos/service.js';
import { registerDdosRoutes } from './ddos/routes.js';
import type { MailNetwork } from './mail/check.js';
import { createMailService, type MailService, type TransportFactory } from './mail/service.js';
import { registerMailRoutes } from './mail/routes.js';
import { createMailTests } from './mail/tests.js';
import { createStalwartService, type StalwartResolver } from './stalwart/service.js';
import type { StalwartClientFactory } from './stalwart/client.js';
import { registerStalwartRoutes } from './stalwart/routes.js';
import { createApprovalService } from './notify/approvals.js';
import type { DiscordApi } from './notify/discord.js';
import { registerNotifyRoutes } from './notify/routes.js';
import { createPaymentsService } from './payments/service.js';
import { createCrashHelpService } from './crash/service.js';
import { registerCrashRoutes } from './crash/routes.js';
import { registerPaymentRoutes } from './payments/routes.js';
import { createNotifyService } from './notify/service.js';
import { trustedHosts } from './lib/trusted-hosts.js';

export interface BuildOptions {
  readonly config: Config;
  /** Inject a driver (tests); otherwise chosen by MH_DOCKER_DRIVER. */
  readonly docker?: DockerDriver;
  readonly logger?: boolean;
  /** DNS lookup for webhook targets (tests answer without a network). */
  readonly resolver?: Resolver;
  /** Tests catch outgoing mails here instead of reaching a mail server. */
  readonly mailTransport?: TransportFactory;
  /** Tests answer DNS and TCP for the mail check here. */
  readonly mailNetwork?: MailNetwork;
  /** Tests answer Discord here. */
  readonly discord?: DiscordApi;
  /** Tests answer Stalwart's management API and the DNS checks here. */
  readonly stalwart?: StalwartClientFactory;
  readonly stalwartResolver?: StalwartResolver;
}

export interface BuiltApp {
  readonly app: Api;
  readonly mail: MailService;
  readonly ctx: AppContext;
  readonly servers: ServerService;
  /** Own-domain DNS automation; tests trigger its IP check directly. */
  readonly dns: DnsAutomation;
  /** NetBird automation; tests trigger its self-repair directly. */
  readonly netbird: NetbirdAutomation;
  readonly gateway: AddressGateway;
  /** Cloud backups; tests run the upload queue directly. */
  readonly cloud: CloudService;
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<void>;
}

const BODY_LIMIT_MB = 2;
const GLOBAL_RATE_LIMIT = 600;
const HOST_SAMPLE_SECONDS = 5;
/** How often the panel asks GitHub on its own (token reminders); a check is cached for an hour anyway. */
const UPDATE_WATCH_HOURS = 6;
const UPDATE_WATCH_MS = UPDATE_WATCH_HOURS * MS_PER_HOUR;
const SERVER_ERROR_FROM = 500;
const COMPRESS_MIN_BYTES = 1024;
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';

function createDriver(config: Config): DockerDriver {
  if (config.dockerDriver === 'fake') {
    return createFakeDriver({
      stepMs: config.fakeStepMs ?? FAKE_STEP_MS_DEFAULT,
      simulatePlayers: config.demo,
    });
  }
  return createDockerDriver(config);
}

export async function buildApp(options: BuildOptions): Promise<BuiltApp> {
  const { config } = options;
  setUserAgent(config.version);
  fs.mkdirSync(config.dataDir, { recursive: true });
  const database = openDatabase(path.join(config.dataDir, 'panel.db'));

  // The visitor's real IP comes from X-Forwarded-For only behind a proxy the admin trusts, or the own HTTPS gateway.
  const proxies = { isGateway: (_address: string): boolean => false };
  // An app that embeds the panel (motor mode) sends every visitor through itself: its X-Forwarded-For counts, so
  // limits and the audit log see the visitor instead of that one app.
  const fromApp = trustedHosts(config.trustProxyFrom);
  const app = Fastify({
    logger: options.logger === false ? false : { level: config.logLevel },
    trustProxy: (address: string) => config.trustProxy || proxies.isGateway(address) || fromApp.has(address),
    bodyLimit: BODY_LIMIT_MB * BYTES_PER_MB,
  }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  // API clients often send "content-type: application/json" with an empty body on action endpoints.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    async (_request: object, body: string) => {
      if (!body.trim()) return undefined;
      try {
        return JSON.parse(body) as unknown;
      } catch (err) {
        throw new AppError(HTTP_BAD_REQUEST, 'invalid_json', {}, { cause: err });
      }
    },
  );

  const secrets = createSecretBox(config.secret);
  const events = createEventBus();
  const settings = createSettingsService(database.db, config, secrets);
  const ctx: AppContext = {
    config,
    db: database.db,
    log: app.log,
    secrets,
    events,
    settings,
    audit: createAuditService(database.db),
    sessions: createSessionStore(database.db),
    access: createAccessService(database.db),
    docker: options.docker ?? createDriver(config),
  };
  const servers = createServerService(ctx);
  const files = createFileService(config);
  const backups = createBackupService(ctx, servers);
  const schedules = createScheduleService(ctx, servers, backups);
  const webhooks = createWebhookService(ctx, options.resolver);
  const netbird = createNetbirdAutomation(ctx, servers);
  const gateway = createAddressGateway(ctx, netbird);
  const dns = createDnsAutomation(ctx, servers);
  const https = createHttpsGateway(ctx, () => dns.status().domain);
  proxies.isGateway = https.isGateway;
  const minecraftLink = createMinecraftLinkService(ctx, servers);
  const ddos = createDdosService(ctx, servers);
  const mail = createMailService(ctx, options.mailTransport, options.mailNetwork);
  mail.init(servers);
  const stalwart = createStalwartService(ctx, mail, dns, options.stalwart, options.stalwartResolver);
  const notify = createNotifyService(ctx, mail, options.discord);
  const market = createMarketService(ctx, servers, files);
  const geyser = createGeyserService(ctx, servers, market);
  const voiceChat = createVoiceChatService(ctx, servers, market);
  const networks = createNetworkService(ctx, servers, market);
  const playerDetails = createPlayerDetailService(servers);
  const craftAttack = createCraftAttackService(ctx, { servers, market, players: playerDetails, geyser });
  const orders = createOrderService(ctx, {
    servers,
    geyser,
    voice: voiceChat,
    schedules,
    notify,
    craftAttack,
  });
  // Approved server requests are orders too: same add-ons, same order of things.
  const approvals = createApprovalService(ctx, mail, notify, { ...servers, create: orders.create });
  notify.start();
  const alerts = createAlertService(ctx, notify);
  watchServerAlerts(ctx, servers, alerts);
  const cloud = createCloudService(ctx, backups, alerts);

  // Smaller answers load faster, above all the web app's scripts on a phone. Only text-like types are packed.
  await app.register(compress, { global: true, threshold: COMPRESS_MIN_BYTES, encodings: ['br', 'gzip'] });
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
        fontSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: null,
      },
    },
    crossOriginEmbedderPolicy: false,
    hsts: false,
    // Only the panel's own pages learn where a request came from (never other sites): that is how the panel
    // learns its public name (badge packs) when no panel domain was entered.
    referrerPolicy: { policy: 'same-origin' },
  });
  await app.register(cookie);
  await app.register(rateLimit, {
    global: true,
    max: GLOBAL_RATE_LIMIT,
    timeWindow: '1 minute',
    errorResponseBuilder: (_request, context) => ({
      statusCode: HTTP_TOO_MANY,
      code: 'rate_limited',
      message: `retry in ${Math.ceil(context.ttl / MS_PER_SECOND)}s`,
    }),
  });
  await app.register(multipart, { limits: { fileSize: config.maxUploadBytes, files: 50 } }); // eslint-disable-line ts-patterns/no-magic-numbers -- at most 50 files per upload request
  await app.register(websocket);
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'MorniHosting API',
        description:
          'REST-API des MorniHosting-Panels. Anmeldung mit einem API-Token: Header `Authorization: Bearer mh_…` (unter „API-Zugänge“ erstellen).',
        version: config.version,
      },
      components: {
        securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
      },
      security: [{ bearer: [] }],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/api/docs' });

  // www.<panel domain> (NetBird sends it here too) → the panel domain itself, before anything else.
  app.addHook('onRequest', createWwwRedirect(ctx));
  app.addHook('onRequest', createAuthHook(ctx));

  app.setErrorHandler((err: FastifyError, request, reply) => {
    if (err instanceof AppError) return reply.code(err.status).send({ error: err.code, params: err.params });
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(HTTP_BAD_REQUEST).send({
        error: 'validation',
        issues: err.validation.map((v) => ({ path: v.instancePath, message: v.message })),
      });
    }
    if (err.statusCode === HTTP_TOO_MANY) return reply.code(HTTP_TOO_MANY).send({ error: 'rate_limited' });
    if (err.statusCode && err.statusCode < SERVER_ERROR_FROM) {
      return reply
        .code(err.statusCode)
        .send({ error: err.code?.toLowerCase() ?? 'bad_request', message: err.message });
    }
    request.log.error({ err }, 'request failed');
    return reply.code(HTTP_INTERNAL).send({ error: 'internal' });
  });

  registerAuthRoutes(app, ctx, mail);
  registerPasskeyRoutes(app, ctx);
  registerServerRoutes(app, ctx, servers, orders);
  registerImportRoutes(app, ctx, servers);
  registerFileRoutes(app, ctx, servers, files);
  registerMarketRoutes(app, ctx, servers, market);
  registerGeyserRoutes(app, ctx, geyser);
  registerVoiceChatRoutes(app, ctx, voiceChat);
  registerNetworkRoutes(app, ctx, networks);
  const netbirdExit = createNetbirdExit(ctx, undefined, options.resolver);
  const exitWatch = createExitWatch(ctx, netbirdExit, alerts, netbird);
  registerNetbirdRoutes(app, { netbird, dns, exit: netbirdExit, forwards: gateway.forwards });
  registerDnsRoutes(app, dns);
  registerHttpsRoutes(app, https);
  registerGameArtRoutes(app, ctx);
  registerItemIconRoutes(app, ctx);
  registerHeadRoutes(app, ctx);
  registerMinecraftRoutes(app, minecraftLink);
  registerBackupRoutes(app, ctx, servers, backups, cloud);
  registerCloudRoutes(app, ctx, servers, cloud);
  registerScheduleRoutes(app, ctx, servers, schedules);
  registerWebhookRoutes(app, webhooks);
  registerMailRoutes(app, ctx, mail, createMailTests(ctx, mail, stalwart.client));
  registerStalwartRoutes(app, stalwart);
  registerNotifyRoutes(app, ctx, notify, approvals);
  registerPaymentRoutes(app, ctx, createPaymentsService(ctx, notify));
  registerCrashRoutes(app, ctx, createCrashHelpService(ctx, { servers, backups, files, notify, market }));
  registerUserRoutes(app, ctx, mail);
  registerTeamRoutes(app, ctx);
  registerPlayerDetailRoutes(app, ctx, playerDetails);
  registerCraftAttackRoutes(app, ctx, craftAttack);
  registerImpressumRoutes(app, ctx);
  registerTokenRoutes(app, ctx);
  registerAuditRoutes(app, ctx);
  registerSettingsRoutes(app, ctx);
  registerTransferRoutes(app, ctx, createTransferService(ctx));
  const updates = createUpdateService(ctx, alerts);
  registerSystemRoutes(app, updates);
  registerDdosRoutes(app, ddos);
  registerQuotaRoutes(app, createQuotaService(ctx, servers));
  registerPreloadRoutes(app, createPreloadService(ctx, servers));
  registerWebSocket(app, ctx, servers, alerts);

  // In motor mode another app is the front: no web interface, no start page – only the API.
  const hasWeb = !config.headless && fs.existsSync(path.join(config.webDir, 'index.html'));
  if (hasWeb) {
    await app.register(fastifyStatic, {
      root: config.webDir,
      wildcard: false,
      index: false,
      // Built files carry a hash in their name, so the browser may keep them; everything else is checked each time.
      setHeaders: (res, file) => {
        res.header(
          'cache-control',
          file.includes(`${path.sep}assets${path.sep}`) ? IMMUTABLE_CACHE : 'no-cache',
        );
      },
    });
  }
  app.setNotFoundHandler((request, reply) => {
    // Missing build files (e.g. an old chunk after an update) must stay 404, not turn into the page.
    const wantsPage =
      request.method === 'GET' && !request.url.startsWith('/api/') && !request.url.startsWith('/assets/');
    if (wantsPage && hasWeb) return reply.type('text/html').sendFile('index.html');
    return reply.code(HTTP_NOT_FOUND).send({ error: 'not_found' });
  });

  const intervals: NodeJS.Timeout[] = [];
  return {
    app,
    mail,
    ctx,
    servers,
    dns,
    netbird,
    gateway,
    cloud,
    start: async () => {
      sampleHostCpu();
      await gateway.start();
      exitWatch.start();
      alerts.start();
      // Learns what RAM the machine really has (a Proxmox container shows the host's in /proc).
      void hostInfo(ctx.docker, ctx.config.dataDir);
      intervals.push(setInterval(sampleHostCpu, HOST_SAMPLE_SECONDS * MS_PER_SECOND));
      intervals.push(setInterval(() => ctx.sessions.purgeExpired(), MS_PER_HOUR));
      mail.purgeStale();
      intervals.push(setInterval(() => mail.purgeStale(), MS_PER_HOUR));
      files.purgeOld();
      intervals.push(setInterval(() => files.purgeOld(), MS_PER_HOUR));
      // Reminds before the GitHub token runs out (private repository), also when nobody opens the panel.
      intervals.push(setInterval(() => void updates.watch().catch(() => undefined), UPDATE_WATCH_MS));
      backups.init();
      cloud.start();
      ddos.init();
      void https.init();
      webhooks.init();
      await servers.init();
      schedules.init();
    },
    stop: async () => {
      await gateway.stop();
      exitWatch.stop();
      alerts.stop();
      cloud.stop();
      intervals.forEach(clearInterval);
      schedules.shutdown();
      notify.stop();
      dns.shutdown();
      servers.shutdown();
      ctx.docker.close();
      await app.close();
      database.close();
    },
  };
}
