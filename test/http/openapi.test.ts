import { describe, expect, it } from 'vitest';

import { documentedOperations, requireDocumentation } from '../../src/http/openapi.ts';
import { testApp } from '../app.ts';

interface OpenApiDocument {
  paths: Record<string, Record<string, { summary?: string; security?: unknown; parameters?: unknown } | undefined>>;
  components: { securitySchemes: { bearerAuth: { type: string } } };
}

describe('OpenAPI', () => {
  it('publishes Swagger UI and a document that lists every API route', async () => {
    const { app } = await testApp();
    const ui = await app.inject({ method: 'GET', url: '/docs' });
    expect(ui.statusCode).toBe(200);
    expect(ui.body).toContain('swagger');

    const spec = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(spec.statusCode).toBe(200);
    const body = spec.json<OpenApiDocument>();
    expect(body.components.securitySchemes.bearerAuth.type).toBe('http');

    const published: string[] = [];
    for (const [path, item] of Object.entries(body.paths)) {
      for (const method of ['get', 'post', 'patch', 'delete', 'put'] as const) {
        if (item[method]) published.push(`${method.toUpperCase()} ${path}`);
      }
    }
    expect(published.sort()).toEqual(documentedOperations().sort());

    const health = body.paths['/health']?.['get'];
    const levels = body.paths['/levels']?.['get'];
    const place = body.paths['/orders']?.['post'];
    const createUser = body.paths['/admin/users']?.['post'];
    expect(health?.security).toEqual([]);
    expect(levels?.summary).toBe('Elliott levels');
    expect(levels?.security).toEqual([{ bearerAuth: [] }]);
    expect(place?.summary).toBe('Place an order on many accounts');
    expect(createUser?.security).toEqual([{ bearerAuth: [] }]);
  });

  it('refuses to start a route that Swagger does not describe, and ignores protocol routes', () => {
    expect(() => { requireDocumentation('GET', '/not-a-route'); }).toThrow('Missing OpenAPI documentation for GET /not-a-route');
    expect(() => { requireDocumentation('HEAD', '/health'); }).not.toThrow();
    expect(() => { requireDocumentation('OPTIONS', '/health'); }).not.toThrow();
    expect(() => { requireDocumentation('GET', '/docs'); }).not.toThrow();
    expect(() => { requireDocumentation('GET', '/docs/static/index.js'); }).not.toThrow();
  });
});
