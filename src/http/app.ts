import { randomBytes } from 'node:crypto';

import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

import type { Services } from '../container.ts';
import { sameSecret, sha256 } from '../data/crypto.ts';
import { BrokerError } from '../domain/broker-error.ts';
import { AppError, badRequest, unauthorized } from '../domain/errors.ts';
import { must } from '../domain/invariant.ts';
import { traceFrom, traceparent, type TraceContext } from '../logging.ts';
import type { Principal } from '../usecases/identity.ts';
import { adminRoutes } from './routes/admin.ts';
import { authRoutes, publicAuthRoutes } from './routes/auth.ts';
import { billingRoutes, razorpayWebhookRoutes } from './routes/billing.ts';
import { brokerAccountRoutes, brokerPublicRoutes } from './routes/brokers.ts';
import { registerOpenApi } from './openapi.ts';
import { createEgressLookup, marketRoutes } from './routes/market.ts';
import { orderRoutes } from './routes/orders.ts';
import { streamRoutes } from './routes/stream.ts';

declare module 'fastify' {
  interface FastifyRequest {
    principal: Principal | null;
    /** Set by the first onRequest hook; null only before it runs. */
    trace: TraceContext | null;
  }
}

/** The signed-in caller. Only call from routes registered behind [requireUser]. */
export const principalOf = (request: FastifyRequest): Principal => must(request.principal, 'a signed-in caller (the route is behind requireUser)');

/** The token from `Authorization: Bearer <token>`. */
export function bearerToken(request: FastifyRequest): string {
  const [, token] = /^Bearer\s+(\S+)$/i.exec(request.headers.authorization ?? '') ?? [];
  if (!token) throw unauthorized();
  return token;
}

/** Builds the HTTP API. Doesn't listen; call `listen` or use `inject` in tests. */
export async function buildApp(s: Services): Promise<FastifyInstance> {
  const { config } = s;
  // Typed as Fastify's base logger (a checked assignment, not a cast) so the app's type stays the default instance.
  const loggerInstance: FastifyBaseLogger = s.logger;
  const app = Fastify({
    loggerInstance,
    // Fly's proxy sits in front, so the client IP is in X-Forwarded-For.
    trustProxy: true,
    bodyLimit: 256 * 1024,
    genReqId: () => randomBytes(8).toString('hex'),
    // The guide's apps call /api/v1/...; the same routes are also mounted at the root.
    rewriteUrl(req) {
      const url = req.url ?? '/';
      if (url === '/api/v1' || url.startsWith('/api/v1/')) {
        const rest = url.slice('/api/v1'.length);
        return rest === '' ? '/' : rest;
      }
      return url;
    },
  });

  app.decorateRequest('principal', null);
  app.decorateRequest('trace', null);
  app.addHook('onRequest', async (request, reply) => {
    const trace = traceFrom(request.headers['traceparent']);
    request.trace = trace;
    request.log = request.log.child({ traceId: trace.traceId, spanId: trace.spanId });
    reply.header('traceparent', traceparent(trace));
  });

  await app.register(cors, {
    origin: config.CORS_ORIGINS.length ? config.CORS_ORIGINS : false,
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key', 'traceparent'],
    maxAge: 600,
  });
  await app.register(rateLimit, { max: config.RATE_LIMIT_PER_MINUTE, timeWindow: '1 minute' });
  await app.register(websocket);

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    const { status, body } = errorResponse(error);
    if (status === 500) request.log.error({ err: error }, 'unhandled error');
    return reply.status(status).send(body);
  });
  app.setNotFoundHandler((_request, reply) => reply.status(404).send({ error: { code: 'not_found', message: 'No such endpoint.' } }));

  // Before the routes, so each one is checked against the OpenAPI catalogue and shows up in /docs.
  await registerOpenApi(app, config.PUBLIC_URL);

  const egressIp = createEgressLookup(s.fetch);
  app.get('/health', async () => {
    const body: Record<string, unknown> = {
      status: 'ok',
      service: 'nexora-backend',
      version: s.version,
      liveTrading: config.LIVE_TRADING,
      billing: config.BILLING_ENABLED,
    };
    const registered = config.REGISTERED_EGRESS_IPS;
    if (registered.length > 0) {
      const ip = await egressIp();
      const matches = ip === null ? null : registered.includes(ip);
      body['egress'] = { ip, registered, matches };
      if (matches === false) body['status'] = 'egress_mismatch';
    }
    return body;
  });

  // Public: sign-in, JWKS, broker redirects and webhooks.
  await app.register(publicAuthRoutes(s));
  await app.register(brokerPublicRoutes(s));
  await app.register(razorpayWebhookRoutes(s));
  await app.register(streamRoutes(s));

  // Admin: a separate static credential, never a user session.
  await app.register(async (admin) => {
    admin.addHook('onRequest', async (request) => {
      const expected = config.ADMIN_TOKEN;
      if (!expected) throw new AppError(404, 'not_found', 'No such endpoint.');
      if (!sameSecret(bearerToken(request), expected)) throw new AppError(403, 'forbidden', 'Admin credential required.');
    });
    await admin.register(adminRoutes(s));
  });

  // Signed-in users.
  await app.register(async (secured) => {
    secured.addHook('onRequest', async (request) => {
      request.principal = await s.identity.authenticate(bearerToken(request));
      request.log = request.log.child({ userId: request.principal.user.id, sessionId: request.principal.sessionId });
    });
    await secured.register(authRoutes(s));
    await secured.register(brokerAccountRoutes(s));
    await secured.register(orderRoutes(s));
    await secured.register(marketRoutes(s, egressIp));
    await secured.register(billingRoutes(s));
  });

  return app;
}

/** The status and `{ error }` body for anything a route throws. Unknown errors are 500s, with details only in the log. */
export function errorResponse(error: Error & { statusCode?: number }): { status: number; body: { error: Record<string, unknown> } } {
  if (error instanceof AppError) {
    const { code, message, details } = error;
    return { status: error.status, body: { error: details ? { code, message, details } : { code, message } } };
  }
  if (error instanceof BrokerError) {
    const status = error.code === 'AUTH_EXPIRED' ? 401 : 502;
    return { status, body: { error: { code: 'broker_error', message: error.message, details: { code: error.code } } } };
  }
  const status = error.statusCode ?? 500;
  if (status === 429) return { status, body: { error: { code: 'rate_limited', message: 'Too many requests. Try again in a minute.' } } };
  if (status >= 400 && status < 500) return { status, body: { error: { code: 'bad_request', message: error.message } } };
  return { status: 500, body: { error: { code: 'internal', message: 'Something went wrong on the server.' } } };
}

/**
 * Runs [fn] at most once per `Idempotency-Key`. A replay with the same body
 * gets the stored response (and `Idempotent-Replayed: true`); a different
 * body for the key is refused. Without this, a retry on a flaky connection
 * would place a second real order.
 */
export async function idempotent(
  s: Services,
  request: FastifyRequest,
  reply: FastifyReply,
  operation: string,
  fn: (key: string) => Promise<{ status: number; body: unknown }>,
) {
  const key = request.headers['idempotency-key'];
  if (typeof key !== 'string' || !/^[\w.:-]{8,200}$/.test(key)) {
    throw badRequest('Send an Idempotency-Key header (8–200 letters, digits, - _ . :), unique per intended action.');
  }
  const userId = principalOf(request).user.id;
  const hash = sha256(JSON.stringify({ operation, params: request.params ?? null, body: request.body ?? null }));
  const start = await s.orders.beginIdempotent(userId, key, operation, hash);
  if (start.state === 'replay') return reply.status(start.statusCode).header('Idempotent-Replayed', 'true').send(start.response);
  if (start.state === 'in_progress') throw new AppError(409, 'idempotency_in_progress', 'A request with this Idempotency-Key is still running.');
  if (start.state === 'mismatch') throw new AppError(422, 'idempotency_mismatch', 'This Idempotency-Key was used for a different request.');
  let result: { status: number; body: unknown };
  try {
    result = await fn(key);
  } catch (e) {
    if (e instanceof AppError) {
      // Refused before anything reached a broker: the key is free to retry.
      await s.orders.releaseIdempotent(userId, key);
    } else {
      await s.orders.finishIdempotent(userId, key, 500, { error: { code: 'internal', message: 'Check GET /orders before retrying with a new key.' } });
    }
    throw e;
  }
  await s.orders.finishIdempotent(userId, key, result.status, result.body);
  return reply.status(result.status).send(result.body);
}
