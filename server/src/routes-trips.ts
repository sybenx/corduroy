// The resorts this server has maps for. Trips build themselves from the
// data (see filing.ts); there is nothing to create or edit.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Ctx } from './app.js';
import { packageDir } from './packages.js';
import type { Helpers } from './routes-media-chat.js';

export async function registerTripRoutes(app: FastifyInstance, ctx: Ctx, _h: Helpers): Promise<void> {
  const { store } = ctx;
  await app.register(async (api) => {
    api.get('/api/resorts', async () => ({
      resorts: store.listResorts()
        .filter((r) => existsSync(join(packageDir(ctx.cfg.packagesDir, r.id), 'boundary.geojson')))
        .map((r) => store.resortSummary(r)),
    }));
  });
}
