// Group chat. Messages are always kept; outside a trip they have no trip.
import type { DB, Seq } from './db.js';
import type { S } from './contract.js';
import type { Hub } from './hub.js';
import { place, type RiderRow, type Store } from './store.js';

export type Message = S['Message'];
export type MessageIn = S['MessageIn'];

export class Messages {
  constructor(private db: DB, private store: Store, private seq: Seq, private hub: Hub) {}

  get(id: string): Message | undefined {
    return this.db.prepare('SELECT id, rider_id, t, text, trip_id FROM messages WHERE id = ?').get(id) as Message | undefined;
  }

  /** Stores a message (or returns the one already stored under its id). */
  post(rider: RiderRow, body: MessageIn): { message: Message; created: boolean } {
    const id = body.id.toLowerCase();
    const prior = this.get(id);
    if (prior) return { message: prior, created: false };
    const at = place(this.store.spans(rider.group_id), body.t);
    this.db.prepare(
      'INSERT INTO messages (id, rider_id, group_id, trip_id, day, t, text, seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, rider.id, rider.group_id, at?.span.trip.id ?? null, at?.day ?? null, body.t, body.text, this.seq.next(), Date.now());
    const message = this.get(id)!;
    this.hub.broadcast(rider.group_id, { type: 'message', message });
    return { message, created: true };
  }

  list(groupId: string, before: number | null, limit: number): Message[] {
    const bf = before !== null ? ' AND t < ?' : '';
    const args: unknown[] = [groupId];
    if (before !== null) args.push(before);
    args.push(limit);
    return this.db.prepare(`SELECT id, rider_id, t, text, trip_id FROM messages WHERE group_id = ?${bf} ORDER BY t DESC, id DESC LIMIT ?`).all(...args) as Message[];
  }
}
