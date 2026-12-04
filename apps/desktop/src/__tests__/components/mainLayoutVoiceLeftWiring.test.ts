// @vitest-environment node
// A source scan of the wiring, like mainLayoutBansWiring.test.ts. The three
// voice occupancy handlers MainLayout registers live in
// services/voiceOccupancySocketHandlers.ts (their behaviour, with the real
// voice store: __tests__/services/voiceOccupancySocketHandlers.test.ts).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const LAYOUT = fileURLToPath(new URL('../../components/layout/MainLayout.tsx', import.meta.url));
const HANDLERS = fileURLToPath(new URL('../../services/voiceOccupancySocketHandlers.ts', import.meta.url));
const source = readFileSync(LAYOUT, 'utf8');
const handlers = readFileSync(HANDLERS, 'utf8');

function voiceUserLeftHandler(): string {
  const start = handlers.indexOf('userLeft:');
  expect(start, 'userLeft handler not found').toBeGreaterThan(-1);
  const end = handlers.indexOf('};', start);
  expect(end, 'end of userLeft handler not found').toBeGreaterThan(start);
  return handlers.slice(start, end);
}

describe('MainLayout hands a voice departure\'s epoch to the store', () => {
  it('passes the epoch on, and a departure the store ignores ends the handler before the leave sound', () => {
    const handler = voiceUserLeftHandler();
    expect(handler).toMatch(/\{\s*channelId,\s*userId,\s*epoch,\s*occupancyVersion\s*\}/);
    const ignored = handler.search(/removeUserFromChannel\(channelId, userId, epoch, occupancyVersion\) === false\) return;/);
    expect(ignored, 'the store\'s answer is not checked').toBeGreaterThan(-1);
    const sound = handler.indexOf('playLeaveSound()');
    expect(sound).toBeGreaterThan(ignored);
    // The store is asked once
    expect(handler.match(/removeUserFromChannel\(/g) ?? []).toHaveLength(1);
  });

  it('a deleted space\'s voice lists go with what they reflected (stores/voiceOccupancy.ts)', () => {
    const start = source.indexOf('serverDeleted:');
    expect(start, 'serverDeleted handler not found in MainLayout').toBeGreaterThan(-1);
    const handler = source.slice(start, source.indexOf('announcementInit:', start));
    const cleared = handler.indexOf('useVoiceStore.setState({ channelUsers: newChannelUsers });');
    const forgotten = handler.indexOf('forgetOccupancyVersions(voiceChannelIds);');
    expect(cleared).toBeGreaterThan(-1);
    expect(forgotten).toBeGreaterThan(cleared);
  });

  it('the event table routes voice:user_left to that handler', () => {
    expect(source).toMatch(/\['voice:user_left', handlers\.voiceUserLeft\]/);
    expect(source).toMatch(/voiceUserLeft: voiceOccupancySocketHandlers\.userLeft,/);
    expect(source).toMatch(/\['voice:user_joined', handlers\.voiceUserJoined\]/);
    expect(source).toMatch(/voiceUserJoined: voiceOccupancySocketHandlers\.userJoined,/);
    expect(source).toMatch(/\['voice:channel_users', handlers\.voiceChannelUsers\]/);
    expect(source).toMatch(/voiceChannelUsers: voiceOccupancySocketHandlers\.channelUsers,/);
  });
});
