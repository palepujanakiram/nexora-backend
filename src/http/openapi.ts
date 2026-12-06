import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { FastifyInstance, FastifySchema } from 'fastify';
import { z } from 'zod';

import {
  AnalyticsQuery,
  CheckoutBody,
  CompleteLinkBody,
  HolidayBody,
  InstrumentQuery,
  KillSwitchBody,
  LevelsQuery,
  LinkAccountBody,
  ListOrdersQuery,
  ModifyOrderBody,
  OtpRequestBody,
  OtpVerifyBody,
  ParseSignalBody,
  PlaceOrderBody,
  QuotesQuery,
  PlanBody,
  RefreshBody,
  RefreshInstrumentsBody,
  RegisterClientBody,
  RegisterUserBody,
  SignalsFeedQuery,
  SignupRequestBody,
  SignupVerifyBody,
  SubsetBody,
  UpdateAccountBody,
} from './schemas.ts';

type Auth = 'public' | 'user' | 'admin';

interface Operation {
  tag: string;
  auth: Auth;
  summary: string;
  description: string;
  status: 200 | 201 | 204 | 207;
  idempotent: boolean;
  query?: z.ZodType;
  body?: z.ZodType;
}

const ERROR = {
  description: 'A refused request.',
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message'],
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        details: { type: 'object', additionalProperties: true },
      },
    },
  },
};

function doc(
  tag: string,
  auth: Auth,
  summary: string,
  description: string,
  extra: { query?: z.ZodType; body?: z.ZodType; status?: Operation['status']; idempotent?: boolean } = {},
): Operation {
  const operation: Operation = {
    tag,
    auth,
    summary,
    description,
    status: extra.status ?? 200,
    idempotent: extra.idempotent === true,
  };
  if (extra.query) operation.query = extra.query;
  if (extra.body) operation.body = extra.body;
  return operation;
}

/** Every route the server exposes, except Swagger's own `/docs` pages. Keys are `METHOD /path`. */
const OPERATIONS: Record<string, Operation> = {
  'GET /health': doc('Health', 'public', 'Liveness', 'Process is up. Reports the service version, whether live trading and billing are on, and — when REGISTERED_EGRESS_IPS is set — whether the egress IP is one of them. status is egress_mismatch when it is not. HTTP stays 200 so a lookup blip does not take the process down.'),
  'POST /auth/otp/request': doc('Auth', 'public', 'Request a sign-in code', 'Texts a sign-in code when the number is registered. The answer is the same either way.', { body: OtpRequestBody }),
  'POST /auth/otp/verify': doc('Auth', 'public', 'Verify a sign-in code', 'Returns an access token, a refresh token and the user.', { body: OtpVerifyBody }),
  'POST /auth/signup/request': doc('Auth', 'public', 'Request a sign-up code', 'Checks the form and texts a sign-up code. Every consent must be true.', { body: SignupRequestBody }),
  'POST /auth/signup/verify': doc('Auth', 'public', 'Verify a sign-up code', 'Creates the account and signs in. 409 when the phone or email is already registered.', { body: SignupVerifyBody, status: 201 }),
  'POST /auth/refresh': doc('Auth', 'public', 'Rotate tokens', 'Returns a new access and refresh token. Replaying the old refresh token ends the session.', { body: RefreshBody }),
  'GET /.well-known/jwks.json': doc('Auth', 'public', 'Public keys', 'Ed25519 public keys for verifying access tokens locally.'),
  'GET /me': doc('Auth', 'user', 'Current user', 'The signed-in user: id, phone, email, full name and when the account was created.'),
  'POST /auth/logout': doc('Auth', 'user', 'Sign out', 'Ends this session.', { status: 204 }),
  'GET /auth/sessions': doc('Auth', 'user', 'List sessions', 'Every device session for this user, with the current one marked.'),
  'DELETE /auth/sessions/:id': doc('Auth', 'user', 'Revoke a session', 'Signs one device out.', { status: 204 }),
  'GET /broker-callback/:broker': doc('Brokers', 'public', 'Finish a broker redirect', 'Where Kite and Upstox send the browser after login. The state is single-use and expires after 10 minutes. Returns an HTML page, not JSON.'),
  'GET /brokers/upstox/callback': doc('Brokers', 'public', 'Finish the Upstox redirect', 'Same as /broker-callback/upstox. Register https://<host>/api/v1/brokers/upstox/callback with Upstox; the /api/v1 prefix is accepted on every path.'),
  'POST /webhooks/:broker': doc('Brokers', 'public', 'Broker order postback', 'Triggers a fresh read of the order. The postback body is never trusted on its own. Kite postbacks are checked against the account API secret.'),
  'POST /webhooks/razorpay': doc('Billing', 'public', 'Razorpay webhook', 'Signature-checked and idempotent. This is the only call that activates a subscription.'),
  'GET /stream': doc('Stream', 'public', 'Live updates', 'WebSocket. Send the access token as Authorization: Bearer, or as the access_token query parameter (browsers cannot set headers on a WebSocket). Pushes leg updates, relink prompts and entitlement changes. A bad token closes the socket with code 4401.'),
  'POST /admin/users': doc('Admin', 'admin', 'Create a user', 'Creates a user without the sign-up profile. Bearer token is ADMIN_TOKEN.', { body: RegisterUserBody, status: 201 }),
  'POST /admin/clients': doc('Admin', 'admin', 'Register a client', 'Registers a front end (web, iOS, Android) with its own token lifetimes.', { body: RegisterClientBody, status: 201 }),
  'GET /admin/clients': doc('Admin', 'admin', 'List clients', 'Every registered front end.'),
  'GET /admin/kill-switch': doc('Admin', 'admin', 'Read the kill switch', 'Whether new outbound orders are paused.'),
  'POST /admin/kill-switch': doc('Admin', 'admin', 'Set the kill switch', 'Pauses or resumes every outbound order. Cancels still go out while it is on.', { body: KillSwitchBody }),
  'POST /admin/plans': doc('Admin', 'admin', 'Upsert a plan', 'Creates or replaces a billing plan and its limits.', { body: PlanBody }),
  'POST /admin/holidays': doc('Admin', 'admin', 'Add a holiday', 'No new entries on this day.', { body: HolidayBody, status: 201 }),
  'GET /admin/holidays': doc('Admin', 'admin', 'List holidays', 'Market holidays that block new entries.'),
  'POST /admin/instruments/refresh': doc('Admin', 'admin', 'Refresh the instrument master', 'Downloads broker instrument masters now. Also runs daily at 08:15 IST.', { body: RefreshInstrumentsBody }),
  'GET /admin/reconciliation/issues': doc('Admin', 'admin', 'List reconciliation issues', 'Mismatches the end-of-day comparison found.'),
  'POST /admin/reconciliation/issues/:id/resolve': doc('Admin', 'admin', 'Resolve a reconciliation issue', 'Marks one issue handled. The id is a number.', { status: 204 }),
  'POST /admin/jobs/:name/run': doc('Admin', 'admin', 'Run a job now', 'Jobs: reconcile, eod_reconcile, analytics, sessions_refresh, reencrypt.'),
  'GET /brokers': doc('Brokers', 'user', 'List brokers', 'Supported brokers, their capabilities and the credential fields a link needs.'),
  'GET /broker-accounts': doc('Brokers', 'user', 'List linked accounts', 'The signed-in user\'s accounts, including token health.'),
  'POST /broker-accounts': doc('Brokers', 'user', 'Link an account', 'Stores the account (paper by default) and returns how to log in at the broker. Credentials are encrypted and never returned.', { body: LinkAccountBody, status: 201 }),
  'GET /broker-accounts/:id': doc('Brokers', 'user', 'Get one account', 'One linked account, or 404 when it is missing or belongs to someone else.'),
  'PATCH /broker-accounts/:id': doc('Brokers', 'user', 'Update an account', 'Switches the account between paper and live.', { body: UpdateAccountBody }),
  'GET /broker-accounts/:id/relink': doc('Brokers', 'user', 'Start a fresh broker login', 'A new login challenge for an account whose session needs the user.'),
  'POST /broker-accounts/:id/link': doc('Brokers', 'user', 'Finish a broker login', 'Completes the link with the redirect parameters or the TOTP the user typed.', { body: CompleteLinkBody }),
  'DELETE /broker-accounts/:id': doc('Brokers', 'user', 'Unlink an account', 'Logs out at the broker when it has a logout call, then deletes the account and its stored credentials.', { status: 204 }),
  'POST /broker-accounts/:id/disconnect': doc('Brokers', 'user', 'Disconnect an account', 'Logs out at the broker, then deletes the stored token. Credentials stay, so the account can be connected again.', { status: 204 }),
  'GET /brokers/upstox/connect': doc('Brokers', 'user', 'Start the Upstox login', 'Returns the Upstox login URL. The state is random, single-use and expires in 10 minutes. Client id and secret stay on the server. The first call creates the live account.'),
  'GET /brokers/upstox/status': doc('Brokers', 'user', 'Upstox connection', 'connected, expired or not_connected. Never the token. tradingEnabled is false when the session is unusable or the kill switch is on. marketData stays true when an Analytics Token can still serve quotes.'),
  'POST /brokers/upstox/disconnect': doc('Brokers', 'user', 'Disconnect Upstox', 'Logs out at Upstox, then deletes the stored token.', { status: 204 }),
  'POST /orders': doc('Orders', 'user', 'Place an order on many accounts', 'Fans one order out to each account. Needs an active subscription. Answers 207 with one result per leg. Outside the regular session, Upstox legs are sent as after-market orders; other brokers are refused.', { body: PlaceOrderBody, status: 207, idempotent: true }),
  'GET /orders': doc('Orders', 'user', 'List orders', 'Newest first, each with its legs.', { query: ListOrdersQuery }),
  'GET /orders/:id': doc('Orders', 'user', 'Get one order', 'The parent order and every leg.'),
  'GET /orders/:id/legs/:legId/events': doc('Orders', 'user', 'Leg audit trail', 'Every status change for one leg, with the broker request and response. Credentials are stripped.'),
  'POST /orders/:id/modify': doc('Orders', 'user', 'Modify an order', 'Changes price, quantity, trigger or order type. Not blocked when the subscription lapses, except a user in exit-only mode cannot increase quantity.', { body: ModifyOrderBody, status: 207, idempotent: true }),
  'POST /orders/:id/cancel': doc('Orders', 'user', 'Cancel an order', 'Cancels open legs. Never blocked by the subscription.', { body: SubsetBody, status: 207, idempotent: true }),
  'POST /orders/:id/exit': doc('Orders', 'user', 'Exit a position', 'Cancels the remainder and sends an opposite market order for the quantity the broker still holds. Never blocked by the subscription.', { body: SubsetBody, status: 207, idempotent: true }),
  'GET /instruments': doc('Market', 'user', 'Search the instrument master', 'Canonical instruments. Ids look like NFO:CE:NIFTY:2026-10-29:2450000, with the strike in paise.', { query: InstrumentQuery }),
  'GET /positions': doc('Market', 'user', 'Live positions', 'Positions read from each linked broker. An account whose broker call fails is reported with an error rather than dropped. Never gated by the subscription.'),
  'GET /portfolio/positions': doc('Market', 'user', 'Portfolio positions', 'Same as GET /positions.'),
  'GET /market/quotes': doc('Market', 'user', 'Upstox quotes', 'Full quotes for up to 500 Upstox instrument keys. Uses the daily session, or the Analytics Token when the session has expired. Not blocked by the kill switch.', { query: QuotesQuery }),
  'GET /portfolio/holdings': doc('Market', 'user', 'Upstox holdings', 'Delivery holdings on the user\'s live Upstox account. The Analytics Token is used only when that account is the only live Upstox account on the server.'),
  'POST /signals/parse': doc('Market', 'user', 'Parse a signal', 'Turns free text into a canonical instrument and suggested order fields. Places nothing.', { body: ParseSignalBody }),
  'GET /signals/feed': doc('Market', 'user', 'EMA Pivot signals', 'Live NIFTY and SENSEX signals. The vendor key stays on the server. Defaults are both symbols, timeframes 15m, 30m and 1H, and a history of 5.', { query: SignalsFeedQuery }),
  'GET /levels': doc(
    'Market',
    'user',
    'Elliott levels',
    'Elliott levels for NIFTY and SENSEX, including option-premium readings. The vendor key stays on the server. Omit every query parameter to receive the vendor\'s own defaults (the full levels page). Parameters only trim that payload. The response is the vendor JSON, unchanged.',
    { query: LevelsQuery },
  ),
  'GET /analytics/execution': doc('Analytics', 'user', 'Execution quality', 'Fill rate, slippage and rejections, grouped by broker or instrument. Reads the analytics tables, not the live order tables.', { query: AnalyticsQuery }),
  'GET /analytics/pnl': doc('Analytics', 'user', 'Profit and loss', 'Realised P&L (average cost) and unrealised P&L from the last positions the brokers reported.', { query: AnalyticsQuery }),
  'GET /server/ip': doc('Market', 'user', 'Egress IP', 'The public IP brokers see, the registered IPs, and whether this one matches. Register it with every broker, then set REGISTERED_EGRESS_IPS.'),
  'GET /plans': doc('Billing', 'user', 'List plans', 'Active plans and their limits.'),
  'GET /subscription': doc('Billing', 'user', 'Current subscription', 'Whether this user may trade (full) or only exit (exit_only), plus the plan and period.'),
  'POST /subscription/checkout': doc('Billing', 'user', 'Start checkout', 'Returns a checkout URL for the UPI mandate.', { body: CheckoutBody }),
  'POST /subscription/cancel': doc('Billing', 'user', 'Cancel subscription', 'Cancels at the end of the paid period.'),
};

const SCHEMA_OPTIONS = { target: 'openapi-3.0', io: 'input' } as const;

function toFastifySchema(op: Operation): FastifySchema {
  const success =
    op.status === 204
      ? { description: op.description }
      : { description: op.description, type: 'object', additionalProperties: true };
  const schema: FastifySchema = {
    tags: [op.tag],
    summary: op.summary,
    description: op.description,
    operationId: `${op.tag}_${op.summary}`.replace(/[^A-Za-z0-9]+/g, '_'),
    security: op.auth === 'public' ? [] : [{ bearerAuth: [] }],
    response: { [op.status]: success, 400: ERROR, 401: ERROR, 500: ERROR },
  };
  if (op.query) schema.querystring = z.toJSONSchema(op.query, SCHEMA_OPTIONS);
  if (op.body) schema.body = z.toJSONSchema(op.body, SCHEMA_OPTIONS);
  if (op.idempotent) {
    schema.headers = {
      type: 'object',
      required: ['idempotency-key'],
      properties: {
        'idempotency-key': {
          type: 'string',
          minLength: 8,
          maxLength: 200,
          description: 'Unique per intended action. The same key and body replays the stored response.',
        },
      },
    };
  }
  return schema;
}

/** Fails server startup when a route has no Swagger entry. HEAD, OPTIONS and /docs are not part of the API. */
export function requireDocumentation(method: string, url: string): void {
  if (method === 'HEAD' || method === 'OPTIONS' || url === '/docs' || url.startsWith('/docs/')) return;
  if (!OPERATIONS[`${method} ${url}`]) throw new Error(`Missing OpenAPI documentation for ${method} ${url}`);
}

/** `METHOD /fastify/path` keys, with `:param` written as OpenAPI `{param}`. */
export function documentedOperations(): string[] {
  return Object.keys(OPERATIONS).map((key) => key.replace(/:([A-Za-z0-9_]+)/g, '{$1}'));
}

/** Swagger UI at `/docs` and the OpenAPI document at `/docs/json`. Registered before the API routes. */
export async function registerOpenApi(app: FastifyInstance, publicUrl: string): Promise<void> {
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) requireDocumentation(method, route.url);
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Nexora API',
        description:
          'Order fan-out for NexoraApp. Prices are rupee strings. User routes take Authorization: Bearer <accessToken>. Admin routes take Authorization: Bearer <ADMIN_TOKEN>. The interactive UI is public; the routes it describes are not.',
        version: '2.0.0',
      },
      servers: [{ url: publicUrl }],
      tags: [
        { name: 'Health', description: 'Liveness.' },
        { name: 'Auth', description: 'Sign-up, sign-in and sessions.' },
        { name: 'Brokers', description: 'Broker catalogue, linked accounts and broker callbacks.' },
        { name: 'Orders', description: 'Fan-out place, modify, cancel and exit.' },
        { name: 'Market', description: 'Instruments, positions, signals and levels.' },
        { name: 'Analytics', description: 'Execution quality and P&L.' },
        { name: 'Billing', description: 'Plans and subscriptions.' },
        { name: 'Admin', description: 'Operator endpoints. Bearer token is ADMIN_TOKEN.' },
        { name: 'Stream', description: 'WebSocket updates.' },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            description: 'A user access token, or ADMIN_TOKEN on /admin routes.',
          },
        },
      },
    },
    hideUntagged: true,
    exposeHeadRoutes: false,
    transform: ({ schema, url, route }) => {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      const method = methods.find((candidate) => candidate !== 'HEAD');
      const operation = method ? OPERATIONS[`${method} ${url}`] : undefined;
      // @fastify/websocket sets hide on /stream. The returned schema is what the
      // document uses, so an entry in the catalogue is shown even then.
      if (!operation) return { schema: { ...schema, hide: true }, url };
      return { schema: { ...schema, ...toFastifySchema(operation), hide: false }, url };
    },
  });

  await app.register(swaggerUi, { routePrefix: '/docs' });
}
