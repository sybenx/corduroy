// The resorts this server has maps for. Trips build themselves from the
// data (see filing.ts); there is nothing to create or edit.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Ctx } from './app.js';
import { packageDir } from './packages.js';
import type { Helpers } from './routes-media-chat.js';
import { isOrganizer } from './routes-organizer.js';

export async function registerTripRoutes(app: FastifyInstance, ctx: Ctx, h: Helpers): Promise<void> {
  const { store } = ctx;
  await app.register(async (api) => {
    // Hidden resorts (test areas) only for organizers, marked hidden.
    api.get('/api/resorts', async (req) => {
      const org = isOrganizer(h.optionalAuth(req));
      return {
        resorts: store.listResorts()
          .filter((r) => existsSync(join(packageDir(ctx.cfg.packagesDir, r.id), 'boundary.geojson')))
          .filter((r) => org || !r.hidden)
          .map((r) => store.resortSummary(r)),
      };
    });
  });
}
