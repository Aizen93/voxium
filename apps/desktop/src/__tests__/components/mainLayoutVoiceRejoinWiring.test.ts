// @vitest-environment node
// A source scan, like mainLayoutBansWiring.test.ts: MainLayout's listener
// effect is mounted by no component test.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const LAYOUT = fileURLToPath(new URL('../../components/layout/MainLayout.tsx', import.meta.url));
const source = readFileSync(LAYOUT, 'utf8');

function eventTable(): string {
  const start = source.indexOf('const eventMap');
  expect(start, 'eventMap not found in MainLayout').toBeGreaterThan(-1);
  const end = source.indexOf('];', start);
  expect(end, 'end of eventMap not found in MainLayout').toBeGreaterThan(start);
  return source.slice(start, end);
}

describe('MainLayout wires voice:rejoin to the voice store', () => {
  it('the event table has ONE voice:rejoin entry, beside the other voice events', () => {
    const table = eventTable();
    expect(table.match(/'voice:rejoin'/g) ?? []).toHaveLength(1);
    expect(table).toContain("['voice:rejoin', handlers.voiceRejoin]");
    expect(table.indexOf("'voice:rejoin'")).toBeGreaterThan(table.indexOf("'voice:error'"));
  });

  it('its handler checks the payload and hands the channel and the session it names to handleVoiceRejoin, which decides', () => {
    const start = source.indexOf('voiceRejoin: (');
    expect(start).toBeGreaterThan(-1);
    const body = source.slice(start, source.indexOf('},', start));
    expect(body).toContain("typeof data?.channelId !== 'string'");
    // A transport id only when it is one (an older server sends none)
    expect(body).toContain("typeof data.transportId === 'string' ? data.transportId : undefined");
    expect(body).toContain('useVoiceStore.getState().handleVoiceRejoin(data.channelId, transportId)');
  });
});
