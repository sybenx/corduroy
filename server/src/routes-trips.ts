// Trips from the app (contract 0.4.0) and the resort list to pick from.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Ctx } from './app.js';
import type { S } from './contract.js';
import { ApiError } from './errors.js';
import { packageDir } from './packages.js';
import type { Helpers } from './routes-media-chat.js';
import { createTrip, deleteTrip, TripError, updateTrip } from './trips.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function apiError(err: unknown): never {
  if (err instanceof TripError) throw new ApiError(err.status, err.code, err.message, err.details);
  throw err;
}

export async function registerTripRoutes(app: FastifyInstance, ctx: Ctx, h: Helpers): Promise<void> {
  const { store, db } = ctx;

  await app.register(async (api) => {
    api.get('/api/resorts', async () => ({
      resorts: store.listResorts()
        .filter((r) => existsSync(join(packageDir(ctx.cfg.packagesDir, r.id), 'boundary.geojson')))
        .map((r) => store.resortSummary(r)),
    }));

    api.post('/api/trips', async (req) => {
      const a = h.auth(req);
      const body = h.check<S['TripIn']>('TripIn', req.body);
      try {
        return store.tripView(createTrip(db, store, a.group.id, body).trip);
      } catch (err) { apiError(err); }
    });

    api.patch('/api/trips/:id', async (req) => {
      const a = h.auth(req);
      const { id } = req.params as { id: string };
      if (!UUID.test(id)) throw new ApiError(404, 'not_found', 'No such trip.');
      const body = h.check<S['TripUpdate']>('TripUpdate', req.body);
      try {
        return store.tripView(updateTrip(db, store, a.group.id, id, body));
      } catch (err) { apiError(err); }
    });

    api.delete('/api/trips/:id', async (req, reply) => {
      const a = h.auth(req);
      const { id } = req.params as { id: string };
      if (!UUID.test(id)) throw new ApiError(404, 'not_found', 'No such trip.');
      try {
        deleteTrip(db, store, a.group.id, id);
      } catch (err) { apiError(err); }
      return reply.code(204).send();
    });
  });
}
