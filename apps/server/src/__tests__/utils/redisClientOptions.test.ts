import { describe, it, expect } from 'vitest';
import { createClient } from 'redis';
import { redisClientOptions } from '../../utils/redis';

// The REAL client, never connected: what it resolves from the server's
// options, beside what it resolves from none for the command timeout and the
// maintenance notifications. The second half is the reason for the first. The
// day one of those defaults moves again, or the place the client keeps the
// resolved value does, a test here fails and the options in utils/redis.ts
// are read against the client's notes before anything else.

interface Resolved {
  options?: {
    maintNotifications?: string;
    socket?: { keepAlive?: boolean; keepAliveInitialDelay?: number };
  };
  /** The command options the client applies to every command (its own field). */
  _commandOptions?: { timeout?: number };
}
const resolved = (client: unknown) => client as Resolved;

// Nothing listens on port 1, and no client here connects
const ADDRESS = 'redis://127.0.0.1:1';

describe('the Redis client options, as the real client resolves them', () => {
  it('a command waiting to be sent has no timeout', () => {
    const client = resolved(createClient(redisClientOptions(ADDRESS)));
    expect(client._commandOptions).toBeDefined();
    expect(client._commandOptions?.timeout).toBeUndefined();
  });

  it('the hand-shake asks for no maintenance notifications', () => {
    const client = resolved(createClient(redisClientOptions(ADDRESS)));
    expect(client.options?.maintNotifications).toBe('disabled');
  });

  it('the first keep-alive probe of an idle connection goes out after 5 s', () => {
    const client = resolved(createClient(redisClientOptions(ADDRESS)));
    expect(client.options?.socket?.keepAlive).toBe(true);
    expect(client.options?.socket?.keepAliveInitialDelay).toBe(5000);
  });

  it('a duplicate, as the pub/sub clients are made, resolves the same', () => {
    const duplicate = resolved(createClient(redisClientOptions(ADDRESS)).duplicate());
    expect(duplicate._commandOptions).toBeDefined();
    expect(duplicate._commandOptions?.timeout).toBeUndefined();
    expect(duplicate.options?.maintNotifications).toBe('disabled');
    expect(duplicate.options?.socket?.keepAliveInitialDelay).toBe(5000);
  });

  it('the options carry the address they were asked for', () => {
    expect(redisClientOptions('redis://example.test:6380').url).toBe('redis://example.test:6380');
  });
});

describe('what the client does when it is given no such option (why they are stated)', () => {
  it('rejects a command still waiting to be sent after 5 s', () => {
    expect(resolved(createClient({ url: ADDRESS }))._commandOptions?.timeout).toBe(5000);
  });

  it('asks for maintenance notifications when the server offers them', () => {
    expect(resolved(createClient({ url: ADDRESS })).options?.maintNotifications).toBe('auto');
  });
});
