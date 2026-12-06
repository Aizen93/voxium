import { vi, describe, it, expect, beforeEach } from 'vitest';
import {
  Permissions,
  ALL_PERMISSIONS,
  DEFAULT_EVERYONE_PERMISSIONS,
  permissionsToString,
} from '@voxium/shared';

// ─── Mocks ──────────────────────────────────────────────────────────────────

const prismaMock = {
  server: { findUnique: vi.fn(), findMany: vi.fn() },
  serverMember: { findUnique: vi.fn(), findMany: vi.fn() },
  role: { findFirst: vi.fn(), findMany: vi.fn() },
  memberRole: { findMany: vi.fn() },
  channelPermissionOverride: { findMany: vi.fn() },
  channel: { findUnique: vi.fn() },
  channelMember: { findUnique: vi.fn(), findMany: vi.fn() },
};

vi.mock('../../utils/prisma', () => ({
  prisma: new Proxy({} as Record<string, unknown>, {
    get(_target, prop) {
      return (prismaMock as Record<string, unknown>)[prop as string];
    },
  }),
}));

// ─── Module under test ──────────────────────────────────────────────────────

import {
  computeServerPermissions,
  computeUserChannelPermissions,
  hasServerPermission,
  hasChannelPermission,
  getHighestRolePosition,
  getEffectivePermissions,
  NO_CHANNEL_EFFECTIVE_PERMISSIONS,
  filterVisibleChannels,
  filterChannelsWithPermissions,
  filterVisibleChannelsMulti,
  filterVisibleChannelsForUsers,
  SECURE_MEMBER_PERMISSIONS,
  SECURE_VOICE_MEMBER_PERMISSIONS,
  SECURE_CREATOR_PERMISSIONS,
} from '../../utils/permissionCalculator';

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('permissionCalculator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: user is a member (tests override as needed)
    prismaMock.serverMember.findUnique.mockResolvedValue({ userId: 'user1' });
    // Default: a plaintext channel in srv1 whose server row mirrors whatever
    // the test configured on server.findUnique (channel-permission paths now
    // resolve the owner through the channel fetch)
    prismaMock.channel.findUnique.mockImplementation(async () => {
      const server = (await prismaMock.server.findUnique()) ?? { ownerId: 'someone-else' };
      return { secure: false, serverId: 'srv1', server: { ownerId: server.ownerId } };
    });
    // Default: no secure-channel memberships
    prismaMock.channelMember.findUnique.mockResolvedValue(null);
    prismaMock.channelMember.findMany.mockResolvedValue([]);
  });

  // ── computeServerPermissions ───────────────────────────────────────────

  describe('computeServerPermissions', () => {
    it('returns ALL_PERMISSIONS for the server owner', async () => {
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'owner1' });

      const result = await computeServerPermissions('owner1', 'srv1');

      expect(result).toBe(ALL_PERMISSIONS);
      // Should not query roles since owner short-circuits
      expect(prismaMock.role.findFirst).not.toHaveBeenCalled();
      expect(prismaMock.memberRole.findMany).not.toHaveBeenCalled();
    });

    it('returns 0n when the server does not exist (non-member)', async () => {
      prismaMock.server.findUnique.mockResolvedValue(null);

      const result = await computeServerPermissions('user1', 'nonexistent');

      expect(result).toBe(0n);
    });

    it('returns @everyone permissions for member with no additional roles', async () => {
      const everyonePerms = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES;
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.role.findFirst.mockResolvedValue({
        permissions: permissionsToString(everyonePerms),
      });
      prismaMock.memberRole.findMany.mockResolvedValue([]);

      const result = await computeServerPermissions('user1', 'srv1');

      expect(result).toBe(everyonePerms);
    });

    it('returns combined (OR) permissions from @everyone + additional roles', async () => {
      const everyonePerms = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES;
      const roleAPerms = Permissions.MANAGE_CHANNELS;
      const roleBPerms = Permissions.KICK_MEMBERS;

      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.role.findFirst.mockResolvedValue({
        permissions: permissionsToString(everyonePerms),
      });
      prismaMock.memberRole.findMany.mockResolvedValue([
        { role: { permissions: permissionsToString(roleAPerms) } },
        { role: { permissions: permissionsToString(roleBPerms) } },
      ]);

      const result = await computeServerPermissions('user1', 'srv1');

      const expected = everyonePerms | roleAPerms | roleBPerms;
      expect(result).toBe(expected);
    });

    it('returns ALL_PERMISSIONS when ADMINISTRATOR flag is present in any role', async () => {
      const everyonePerms = Permissions.VIEW_CHANNEL;
      const adminRolePerms = Permissions.ADMINISTRATOR;

      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.role.findFirst.mockResolvedValue({
        permissions: permissionsToString(everyonePerms),
      });
      prismaMock.memberRole.findMany.mockResolvedValue([
        { role: { permissions: permissionsToString(adminRolePerms) } },
      ]);

      const result = await computeServerPermissions('user1', 'srv1');

      expect(result).toBe(ALL_PERMISSIONS);
    });

    it('falls back to DEFAULT_EVERYONE_PERMISSIONS when no @everyone role exists', async () => {
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.role.findFirst.mockResolvedValue(null);
      prismaMock.memberRole.findMany.mockResolvedValue([]);

      const result = await computeServerPermissions('user1', 'srv1');

      expect(result).toBe(DEFAULT_EVERYONE_PERMISSIONS);
    });
  });

  // ── computeUserChannelPermissions ──────────────────────────────────────

  describe('computeUserChannelPermissions on a transaction\'s client', () => {
    /**
     * A transaction's client whose reads each take a turn: a read starts only
     * once the one before it has finished, as on a transaction's one pg
     * connection. `overlapped` turns true if a read starts while another runs.
     */
    function sequentialClient() {
      let running = 0;
      const state = { overlapped: false, reads: [] as string[] };
      const read = <T>(name: string, value: T) => vi.fn(async () => {
        if (running > 0) state.overlapped = true;
        running++;
        state.reads.push(name);
        await new Promise((r) => setTimeout(r, 1));
        running--;
        return value;
      });
      const client = {
        server: { findUnique: read('server', { ownerId: 'someone-else' }) },
        serverMember: { findUnique: read('serverMember', { userId: 'user1' }) },
        role: { findFirst: read('role', { id: 'everyone', permissions: permissionsToString(Permissions.VIEW_CHANNEL) }) },
        memberRole: { findMany: read('memberRole', []) },
        channel: { findUnique: read('channel', { secure: false, type: 'text', serverId: 'srv1', server: { ownerId: 'someone-else' } }) },
        channelMember: { findUnique: read('channelMember', null) },
        channelPermissionOverride: { findMany: read('overrides', []) },
      };
      return { client, state };
    }

    it('reads through the client it is given, one read after the other, and never through the shared client', async () => {
      const { client, state } = sequentialClient();

      const result = await computeUserChannelPermissions('user1', 'ch1', 'srv1', client as never);

      expect(result & Permissions.VIEW_CHANNEL).toBe(Permissions.VIEW_CHANNEL);
      expect(state.reads).toEqual(['channel', 'serverMember', 'role', 'memberRole', 'overrides']);
      expect(state.overlapped).toBe(false);
      expect(prismaMock.channel.findUnique).not.toHaveBeenCalled();
      expect(prismaMock.role.findFirst).not.toHaveBeenCalled();
      expect(prismaMock.channelPermissionOverride.findMany).not.toHaveBeenCalled();
    });

    it('a secure channel\'s two membership reads too, one after the other', async () => {
      const { client, state } = sequentialClient();
      client.channel.findUnique.mockResolvedValueOnce({ secure: true, type: 'text', serverId: 'srv1', server: { ownerId: 'someone-else' } });

      await computeUserChannelPermissions('user1', 'ch1', 'srv1', client as never);

      expect(state.reads).toEqual(['channelMember', 'serverMember']);
      expect(state.overlapped).toBe(false);
      expect(prismaMock.channelMember.findUnique).not.toHaveBeenCalled();
    });

    it('hasChannelPermission passes the client through', async () => {
      const { client } = sequentialClient();

      expect(await hasChannelPermission('user1', 'ch1', 'srv1', Permissions.VIEW_CHANNEL, client as never)).toBe(true);
      expect(client.channelPermissionOverride.findMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.channelPermissionOverride.findMany).not.toHaveBeenCalled();
    });

    // What the override routes ask inside their transaction: the owner and an
    // ADMINISTRATOR view a plaintext channel whatever its overrides deny; a
    // secure channel is decided by membership before either
    it('on that client, the owner and an ADMINISTRATOR view a plaintext channel an override hides', async () => {
      const deniedToEveryone = [{ roleId: 'everyone', allow: '0', deny: permissionsToString(Permissions.VIEW_CHANNEL) }];
      const owner = sequentialClient().client;
      owner.channel.findUnique.mockResolvedValueOnce({ secure: false, type: 'text', serverId: 'srv1', server: { ownerId: 'user1' } });
      owner.channelPermissionOverride.findMany.mockResolvedValue(deniedToEveryone as never);
      expect(await hasChannelPermission('user1', 'ch1', 'srv1', Permissions.VIEW_CHANNEL, owner as never)).toBe(true);

      const admin = sequentialClient().client;
      admin.memberRole.findMany.mockResolvedValue([{ roleId: 'r-admin', role: { permissions: permissionsToString(Permissions.ADMINISTRATOR) } }] as never);
      admin.channelPermissionOverride.findMany.mockResolvedValue(deniedToEveryone as never);
      expect(await hasChannelPermission('user1', 'ch1', 'srv1', Permissions.VIEW_CHANNEL, admin as never)).toBe(true);

      const member = sequentialClient().client;
      member.channelPermissionOverride.findMany.mockResolvedValue(deniedToEveryone as never);
      expect(await hasChannelPermission('user1', 'ch1', 'srv1', Permissions.VIEW_CHANNEL, member as never)).toBe(false);
    });

    it('on that client, the owner does not view a secure channel they are not a member of', async () => {
      const { client } = sequentialClient();
      client.channel.findUnique.mockResolvedValueOnce({ secure: true, type: 'text', serverId: 'srv1', server: { ownerId: 'user1' } });

      expect(await hasChannelPermission('user1', 'ch1', 'srv1', Permissions.VIEW_CHANNEL, client as never)).toBe(false);
    });
  });

  describe('computeUserChannelPermissions', () => {
    it('returns ALL_PERMISSIONS for the owner (bypasses channel overrides)', async () => {
      // computeServerPermissions returns ALL_PERMISSIONS for owner
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'owner1' });

      const result = await computeUserChannelPermissions('owner1', 'ch1', 'srv1');

      expect(result).toBe(ALL_PERMISSIONS);
      // Should not query channel overrides
      expect(prismaMock.channelPermissionOverride.findMany).not.toHaveBeenCalled();
    });

    it('answers no permission in a plaintext channel for someone who is not a member of the space', async () => {
      // callers rest on this alone to keep people outside a space out of its
      // channels (the report route, for one): with no membership the default
      // @everyone permissions, which include VIEW_CHANNEL, are never reached
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.serverMember.findUnique.mockResolvedValue(null);

      expect(await computeUserChannelPermissions('outsider', 'ch1', 'srv1')).toBe(0n);
      expect(await hasChannelPermission('outsider', 'ch1', 'srv1', Permissions.VIEW_CHANNEL)).toBe(false);

      expect(prismaMock.serverMember.findUnique).toHaveBeenCalledWith({
        where: { userId_serverId: { userId: 'outsider', serverId: 'srv1' } },
        select: { userId: true },
      });
      // decided by the membership alone: no role and no override is read
      expect(prismaMock.role.findFirst).not.toHaveBeenCalled();
      expect(prismaMock.memberRole.findMany).not.toHaveBeenCalled();
      expect(prismaMock.channelPermissionOverride.findMany).not.toHaveBeenCalled();
    });

    it('applies @everyone channel deny to remove a permission', async () => {
      const everyonePerms = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES;
      // Optimized: single server lookup, then parallel role/memberRole/overrides queries
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.role.findFirst.mockResolvedValueOnce({
        id: 'everyone-role-id',
        permissions: permissionsToString(everyonePerms),
      });
      prismaMock.memberRole.findMany.mockResolvedValueOnce([]);

      // Channel override: @everyone deny SEND_MESSAGES
      prismaMock.channelPermissionOverride.findMany.mockResolvedValue([
        {
          roleId: 'everyone-role-id',
          allow: permissionsToString(0n),
          deny: permissionsToString(Permissions.SEND_MESSAGES),
        },
      ]);

      const result = await computeUserChannelPermissions('user1', 'ch1', 'srv1');

      // SEND_MESSAGES should be removed
      expect(result & Permissions.SEND_MESSAGES).toBe(0n);
      // VIEW_CHANNEL should remain
      expect(result & Permissions.VIEW_CHANNEL).toBe(Permissions.VIEW_CHANNEL);
    });

    it('applies @everyone channel allow to add a permission', async () => {
      const everyonePerms = Permissions.VIEW_CHANNEL;
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.role.findFirst.mockResolvedValueOnce({
        id: 'everyone-role-id',
        permissions: permissionsToString(everyonePerms),
      });
      prismaMock.memberRole.findMany.mockResolvedValueOnce([]);

      // Channel override: @everyone allow SEND_MESSAGES
      prismaMock.channelPermissionOverride.findMany.mockResolvedValue([
        {
          roleId: 'everyone-role-id',
          allow: permissionsToString(Permissions.SEND_MESSAGES),
          deny: permissionsToString(0n),
        },
      ]);

      const result = await computeUserChannelPermissions('user1', 'ch1', 'srv1');

      expect(result & Permissions.SEND_MESSAGES).toBe(Permissions.SEND_MESSAGES);
      expect(result & Permissions.VIEW_CHANNEL).toBe(Permissions.VIEW_CHANNEL);
    });

    it('applies role channel overrides (allow/deny aggregation)', async () => {
      const everyonePerms =
        Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES | Permissions.ATTACH_FILES;
      const roleAPerms = Permissions.MANAGE_CHANNELS;

      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.role.findFirst.mockResolvedValueOnce({
        id: 'everyone-role-id',
        permissions: permissionsToString(everyonePerms),
      });
      prismaMock.memberRole.findMany.mockResolvedValueOnce([
        { roleId: 'roleA', role: { permissions: permissionsToString(roleAPerms) } },
      ]);

      // Channel overrides:
      // - @everyone: deny ATTACH_FILES
      // - roleA: allow ADD_REACTIONS, deny SEND_MESSAGES
      prismaMock.channelPermissionOverride.findMany.mockResolvedValue([
        {
          roleId: 'everyone-role-id',
          allow: permissionsToString(0n),
          deny: permissionsToString(Permissions.ATTACH_FILES),
        },
        {
          roleId: 'roleA',
          allow: permissionsToString(Permissions.ADD_REACTIONS),
          deny: permissionsToString(Permissions.SEND_MESSAGES),
        },
      ]);

      const result = await computeUserChannelPermissions('user1', 'ch1', 'srv1');

      // ATTACH_FILES removed by @everyone deny
      // Then role aggregation: deny SEND_MESSAGES, allow ADD_REACTIONS
      // allow wins at same level for role overrides (allow applied after deny)
      expect(result & Permissions.ATTACH_FILES).toBe(0n);
      expect(result & Permissions.ADD_REACTIONS).toBe(Permissions.ADD_REACTIONS);
      expect(result & Permissions.SEND_MESSAGES).toBe(0n);
      expect(result & Permissions.VIEW_CHANNEL).toBe(Permissions.VIEW_CHANNEL);
    });

    it('ADMINISTRATOR bypasses channel overrides', async () => {
      const everyonePerms = Permissions.VIEW_CHANNEL;
      const adminRolePerms = Permissions.ADMINISTRATOR;

      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      // Parallel queries: role.findFirst returns @everyone, memberRole returns admin role
      // channelPermissionOverride.findMany runs in parallel but result is discarded
      // since base === ALL_PERMISSIONS
      prismaMock.role.findFirst.mockResolvedValueOnce({
        id: 'everyone-role-id',
        permissions: permissionsToString(everyonePerms),
      });
      prismaMock.memberRole.findMany.mockResolvedValueOnce([
        { roleId: 'admin-role', role: { permissions: permissionsToString(adminRolePerms) } },
      ]);
      // Overrides are fetched in parallel but ignored since ADMINISTRATOR is present
      prismaMock.channelPermissionOverride.findMany.mockResolvedValue([]);

      const result = await computeUserChannelPermissions('user1', 'ch1', 'srv1');

      expect(result).toBe(ALL_PERMISSIONS);
    });

    it('handles no channel overrides (returns base permissions)', async () => {
      const everyonePerms = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES;
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.role.findFirst.mockResolvedValueOnce({
        id: 'everyone-role-id',
        permissions: permissionsToString(everyonePerms),
      });
      prismaMock.memberRole.findMany.mockResolvedValueOnce([]);
      prismaMock.channelPermissionOverride.findMany.mockResolvedValue([]);

      const result = await computeUserChannelPermissions('user1', 'ch1', 'srv1');

      expect(result).toBe(everyonePerms);
    });

    it('returns 0n when the channel does not exist', async () => {
      prismaMock.channel.findUnique.mockResolvedValue(null);

      const result = await computeUserChannelPermissions('user1', 'nope', 'srv1');

      expect(result).toBe(0n);
    });

    it('returns 0n when the channel belongs to a different server than claimed', async () => {
      prismaMock.channel.findUnique.mockResolvedValue({
        secure: false,
        serverId: 'srv-OTHER',
        server: { ownerId: 'user1' },
      });

      const result = await computeUserChannelPermissions('user1', 'ch1', 'srv1');

      expect(result).toBe(0n);
    });

    // ── secure channels: membership-derived, role system fully bypassed ──

    describe('secure channels', () => {
      const secureChannel = (ownerId: string) => ({
        secure: true,
        serverId: 'srv1',
        server: { ownerId },
      });

      it('the server OWNER gets 0n when not a channel member', async () => {
        prismaMock.channel.findUnique.mockResolvedValue(secureChannel('owner1'));
        prismaMock.channelMember.findUnique.mockResolvedValue(null);

        const result = await computeUserChannelPermissions('owner1', 'ch1', 'srv1');

        expect(result).toBe(0n);
        // Role machinery must never even be consulted
        expect(prismaMock.role.findFirst).not.toHaveBeenCalled();
        expect(prismaMock.channelPermissionOverride.findMany).not.toHaveBeenCalled();
      });

      it('an ADMINISTRATOR gets 0n when not a channel member', async () => {
        prismaMock.channel.findUnique.mockResolvedValue(secureChannel('someone-else'));
        prismaMock.channelMember.findUnique.mockResolvedValue(null);
        // Even with an admin role configured, it must not be reached
        prismaMock.role.findFirst.mockResolvedValue({
          id: 'ev', permissions: permissionsToString(Permissions.ADMINISTRATOR),
        });

        const result = await computeUserChannelPermissions('admin-user', 'ch1', 'srv1');

        expect(result).toBe(0n);
      });

      it('a channel member gets exactly the fixed member set', async () => {
        prismaMock.channel.findUnique.mockResolvedValue(secureChannel('someone-else'));
        prismaMock.channelMember.findUnique.mockResolvedValue({ isCreator: false });

        const result = await computeUserChannelPermissions('user1', 'ch1', 'srv1');

        expect(result).toBe(SECURE_MEMBER_PERMISSIONS);
        expect(result & Permissions.MANAGE_MESSAGES).toBe(0n);
      });

      it('the creator additionally gets MANAGE_MESSAGES', async () => {
        prismaMock.channel.findUnique.mockResolvedValue(secureChannel('someone-else'));
        prismaMock.channelMember.findUnique.mockResolvedValue({ isCreator: true });

        const result = await computeUserChannelPermissions('user1', 'ch1', 'srv1');

        expect(result).toBe(SECURE_CREATOR_PERMISSIONS);
        expect(result & Permissions.MANAGE_MESSAGES).toBe(Permissions.MANAGE_MESSAGES);
      });

      it('a stale ChannelMember row without ServerMember row grants nothing', async () => {
        prismaMock.channel.findUnique.mockResolvedValue(secureChannel('someone-else'));
        prismaMock.channelMember.findUnique.mockResolvedValue({ isCreator: false });
        prismaMock.serverMember.findUnique.mockResolvedValue(null);

        const result = await computeUserChannelPermissions('user1', 'ch1', 'srv1');

        expect(result).toBe(0n);
      });

      it('member permissions never include role-grantable extras (no ADMINISTRATOR, no MANAGE_CHANNELS)', async () => {
        prismaMock.channel.findUnique.mockResolvedValue(secureChannel('someone-else'));
        prismaMock.channelMember.findUnique.mockResolvedValue({ isCreator: true });

        const result = await computeUserChannelPermissions('user1', 'ch1', 'srv1');

        expect(result & Permissions.ADMINISTRATOR).toBe(0n);
        expect(result & Permissions.MANAGE_CHANNELS).toBe(0n);
        expect(result & Permissions.CREATE_SECURE_CHANNELS).toBe(0n);
      });

      it('secure VOICE members get CONNECT+SPEAK but no moderation bits (spec §21)', async () => {
        prismaMock.channel.findUnique.mockResolvedValue({ ...secureChannel('someone-else'), type: 'voice' });
        prismaMock.channelMember.findUnique.mockResolvedValue({ isCreator: false });

        const result = await computeUserChannelPermissions('user1', 'ch1', 'srv1');

        expect(result).toBe(SECURE_VOICE_MEMBER_PERMISSIONS);
        expect(result & Permissions.CONNECT).toBe(Permissions.CONNECT);
        expect(result & Permissions.SPEAK).toBe(Permissions.SPEAK);
        // Server-side voice moderation is impossible by design — creator too
        expect(result & Permissions.MUTE_MEMBERS).toBe(0n);
        expect(result & Permissions.DEAFEN_MEMBERS).toBe(0n);
        expect(result & Permissions.MOVE_MEMBERS).toBe(0n);
      });

      it('the secure-voice CREATOR gets the same set — no extra moderation', async () => {
        prismaMock.channel.findUnique.mockResolvedValue({ ...secureChannel('someone-else'), type: 'voice' });
        prismaMock.channelMember.findUnique.mockResolvedValue({ isCreator: true });

        const result = await computeUserChannelPermissions('user1', 'ch1', 'srv1');

        expect(result).toBe(SECURE_VOICE_MEMBER_PERMISSIONS);
      });

      it('a non-member (owner or admin) still gets 0n on a secure voice channel', async () => {
        prismaMock.channel.findUnique.mockResolvedValue({ ...secureChannel('owner1'), type: 'voice' });
        prismaMock.channelMember.findUnique.mockResolvedValue(null);

        expect(await computeUserChannelPermissions('owner1', 'ch1', 'srv1')).toBe(0n);
      });
    });
  });

  // ── getHighestRolePosition ─────────────────────────────────────────────

  describe('getHighestRolePosition', () => {
    it('returns Infinity for the server owner', async () => {
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'owner1' });

      const result = await getHighestRolePosition('owner1', 'srv1');

      expect(result).toBe(Infinity);
      expect(prismaMock.memberRole.findMany).not.toHaveBeenCalled();
    });

    it('returns max position for member with assigned roles', async () => {
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.memberRole.findMany.mockResolvedValue([
        { role: { position: 3 } },
        { role: { position: 7 } },
        { role: { position: 2 } },
      ]);

      const result = await getHighestRolePosition('user1', 'srv1');

      expect(result).toBe(7);
    });

    it('returns 0 for member with no assigned roles (@everyone only)', async () => {
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.memberRole.findMany.mockResolvedValue([]);

      const result = await getHighestRolePosition('user1', 'srv1');

      expect(result).toBe(0);
    });

    it('returns 0 when server does not exist', async () => {
      prismaMock.server.findUnique.mockResolvedValue(null);
      prismaMock.memberRole.findMany.mockResolvedValue([]);

      const result = await getHighestRolePosition('user1', 'nonexistent');

      expect(result).toBe(0);
    });
  });

  // ── hasServerPermission ────────────────────────────────────────────────

  describe('hasServerPermission', () => {
    it('returns true when the user has the requested permission', async () => {
      const everyonePerms = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES;
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.role.findFirst.mockResolvedValue({
        permissions: permissionsToString(everyonePerms),
      });
      prismaMock.memberRole.findMany.mockResolvedValue([]);

      const result = await hasServerPermission('user1', 'srv1', Permissions.VIEW_CHANNEL);

      expect(result).toBe(true);
    });

    it('returns false when the user does not have the requested permission', async () => {
      const everyonePerms = Permissions.VIEW_CHANNEL;
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.role.findFirst.mockResolvedValue({
        permissions: permissionsToString(everyonePerms),
      });
      prismaMock.memberRole.findMany.mockResolvedValue([]);

      const result = await hasServerPermission('user1', 'srv1', Permissions.MANAGE_ROLES);

      expect(result).toBe(false);
    });

    it('returns true for any permission when user is the owner', async () => {
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'owner1' });

      const result = await hasServerPermission('owner1', 'srv1', Permissions.ADMINISTRATOR);

      expect(result).toBe(true);
    });

    it('returns true for any permission when user has ADMINISTRATOR', async () => {
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.role.findFirst.mockResolvedValue({
        permissions: permissionsToString(0n),
      });
      prismaMock.memberRole.findMany.mockResolvedValue([
        { role: { permissions: permissionsToString(Permissions.ADMINISTRATOR) } },
      ]);

      const result = await hasServerPermission('user1', 'srv1', Permissions.MANAGE_ROLES);

      expect(result).toBe(true);
    });
  });

  // ── Reading through a transaction's client ─────────────────────────────

  describe('the server-level reads, given a transaction\'s client', () => {
    /**
     * A transaction client whose every read is recorded, stays pending a few
     * ms (so two issued at once would overlap) and answers what the test set.
     */
    function makeTxClient(rows: { ownerId: string; member: boolean; everyone: bigint; roles: Array<{ permissions: bigint; position: number }> }) {
      let inFlight = 0;
      const stats = { maxInFlight: 0, reads: [] as string[] };
      const read = <T>(name: string, value: T) => vi.fn(async () => {
        inFlight++;
        stats.maxInFlight = Math.max(stats.maxInFlight, inFlight);
        stats.reads.push(name);
        await new Promise((r) => setTimeout(r, 3));
        inFlight--;
        return value;
      });
      const client = {
        server: { findUnique: read('server', { ownerId: rows.ownerId }) },
        serverMember: { findUnique: read('serverMember', rows.member ? { userId: 'user1' } : null) },
        role: { findFirst: read('role', { permissions: permissionsToString(rows.everyone) }) },
        memberRole: {
          findMany: read('memberRole', rows.roles.map((r) => ({ role: { permissions: permissionsToString(r.permissions), position: r.position } }))),
        },
      };
      return { client, stats };
    }

    /** Nothing on the shared client: every model it has must stay untouched. */
    function expectSharedClientUntouched() {
      for (const model of Object.values(prismaMock)) {
        for (const fn of Object.values(model)) expect(fn).not.toHaveBeenCalled();
      }
    }

    it('computeServerPermissions and hasServerPermission read only through it, one read after the other', async () => {
      const { client, stats } = makeTxClient({ ownerId: 'someone-else', member: true, everyone: Permissions.VIEW_CHANNEL, roles: [{ permissions: Permissions.KICK_MEMBERS, position: 3 }] });

      await expect(computeServerPermissions('user1', 'srv1', client as never)).resolves.toBe(Permissions.VIEW_CHANNEL | Permissions.KICK_MEMBERS);
      await expect(hasServerPermission('user1', 'srv1', Permissions.KICK_MEMBERS, client as never)).resolves.toBe(true);

      expect(stats.reads).toEqual(['server', 'serverMember', 'role', 'memberRole', 'server', 'serverMember', 'role', 'memberRole']);
      // never two at once on the transaction's one connection
      expect(stats.maxInFlight).toBe(1);
      expectSharedClientUntouched();
    });

    it('what it reads decides: a member whose role was taken away inside the transaction is refused', async () => {
      const { client } = makeTxClient({ ownerId: 'someone-else', member: true, everyone: 0n, roles: [] });
      // the shared client still sees the role: it must not be what answers
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.memberRole.findMany.mockResolvedValue([{ role: { permissions: permissionsToString(Permissions.KICK_MEMBERS) } }]);

      await expect(hasServerPermission('user1', 'srv1', Permissions.KICK_MEMBERS, client as never)).resolves.toBe(false);
      const { client: gone } = makeTxClient({ ownerId: 'someone-else', member: false, everyone: Permissions.KICK_MEMBERS, roles: [] });
      await expect(hasServerPermission('user1', 'srv1', Permissions.KICK_MEMBERS, gone as never)).resolves.toBe(false);
    });

    it('getHighestRolePosition reads only through it, one read after the other', async () => {
      const { client, stats } = makeTxClient({ ownerId: 'someone-else', member: true, everyone: 0n, roles: [{ permissions: 0n, position: 4 }, { permissions: 0n, position: 9 }] });

      await expect(getHighestRolePosition('user1', 'srv1', client as never)).resolves.toBe(9);

      expect(stats.reads).toEqual(['server', 'memberRole']);
      expect(stats.maxInFlight).toBe(1);
      expectSharedClientUntouched();

      const { client: owner } = makeTxClient({ ownerId: 'user1', member: true, everyone: 0n, roles: [] });
      await expect(getHighestRolePosition('user1', 'srv1', owner as never)).resolves.toBe(Infinity);
      expectSharedClientUntouched();
    });
  });

  // ── hasChannelPermission ───────────────────────────────────────────────

  describe('hasChannelPermission', () => {
    it('returns true when the user has the requested channel permission', async () => {
      const everyonePerms = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES;
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.role.findFirst.mockResolvedValueOnce({
        id: 'everyone-role-id',
        permissions: permissionsToString(everyonePerms),
      });
      prismaMock.memberRole.findMany.mockResolvedValueOnce([]);
      prismaMock.channelPermissionOverride.findMany.mockResolvedValue([]);

      const result = await hasChannelPermission('user1', 'ch1', 'srv1', Permissions.SEND_MESSAGES);

      expect(result).toBe(true);
    });

    it('returns false when channel override denies the permission', async () => {
      const everyonePerms = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES;
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.role.findFirst.mockResolvedValueOnce({
        id: 'everyone-role-id',
        permissions: permissionsToString(everyonePerms),
      });
      prismaMock.memberRole.findMany.mockResolvedValueOnce([]);
      prismaMock.channelPermissionOverride.findMany.mockResolvedValue([
        {
          roleId: 'everyone-role-id',
          allow: permissionsToString(0n),
          deny: permissionsToString(Permissions.SEND_MESSAGES),
        },
      ]);

      const result = await hasChannelPermission('user1', 'ch1', 'srv1', Permissions.SEND_MESSAGES);

      expect(result).toBe(false);
    });
  });

  // ── filterVisibleChannelsMulti (P2 — batched socket-connect hot path) ──

  describe('filterVisibleChannelsMulti', () => {
    it('owner of a server sees all its channels; a non-owned server in the same call is still filtered', async () => {
      const chOwned1 = { id: 'ch-own-1', serverId: 'srv-owned' };
      const chOwned2 = { id: 'ch-own-2', serverId: 'srv-owned' };
      const chOther = { id: 'ch-other-1', serverId: 'srv-other' };

      prismaMock.server.findMany.mockResolvedValue([
        { id: 'srv-owned', ownerId: 'user1' },
        { id: 'srv-other', ownerId: 'someone-else' },
      ]);
      prismaMock.role.findMany.mockResolvedValue([
        {
          id: 'ev-other',
          serverId: 'srv-other',
          permissions: permissionsToString(Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES),
        },
      ]);
      prismaMock.memberRole.findMany.mockResolvedValue([]);
      // The non-owned server hides its channel from @everyone
      prismaMock.channelPermissionOverride.findMany.mockResolvedValue([
        {
          channelId: 'ch-other-1',
          roleId: 'ev-other',
          allow: permissionsToString(0n),
          deny: permissionsToString(Permissions.VIEW_CHANNEL),
        },
      ]);

      const result = await filterVisibleChannelsMulti('user1', [chOwned1, chOwned2, chOther]);

      expect(result).toEqual([chOwned1, chOwned2]);
    });

    it('a member whose combined role permissions equal ALL_PERMISSIONS (ADMINISTRATOR) sees everything', async () => {
      const channels = [
        { id: 'ch-a', serverId: 'srv1' },
        { id: 'ch-b', serverId: 'srv1' },
      ];

      prismaMock.server.findMany.mockResolvedValue([{ id: 'srv1', ownerId: 'someone-else' }]);
      prismaMock.role.findMany.mockResolvedValue([
        { id: 'ev1', serverId: 'srv1', permissions: permissionsToString(Permissions.VIEW_CHANNEL) },
      ]);
      prismaMock.memberRole.findMany.mockResolvedValue([
        {
          serverId: 'srv1',
          roleId: 'admin-role',
          role: { permissions: permissionsToString(Permissions.ADMINISTRATOR) },
        },
      ]);
      // A deny override that would hide ch-a — must be bypassed by ADMINISTRATOR
      prismaMock.channelPermissionOverride.findMany.mockResolvedValue([
        {
          channelId: 'ch-a',
          roleId: 'ev1',
          allow: permissionsToString(0n),
          deny: permissionsToString(Permissions.VIEW_CHANNEL),
        },
      ]);

      const result = await filterVisibleChannelsMulti('user1', channels);

      expect(result).toEqual(channels);
    });

    it('an @everyone override denying VIEW_CHANNEL hides that channel for a plain member; siblings stay visible', async () => {
      const chHidden = { id: 'ch-hidden', serverId: 'srv1' };
      const chVisible = { id: 'ch-visible', serverId: 'srv1' };

      prismaMock.server.findMany.mockResolvedValue([{ id: 'srv1', ownerId: 'someone-else' }]);
      prismaMock.role.findMany.mockResolvedValue([
        {
          id: 'ev1',
          serverId: 'srv1',
          permissions: permissionsToString(Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES),
        },
      ]);
      prismaMock.memberRole.findMany.mockResolvedValue([]);
      prismaMock.channelPermissionOverride.findMany.mockResolvedValue([
        {
          channelId: 'ch-hidden',
          roleId: 'ev1',
          allow: permissionsToString(0n),
          deny: permissionsToString(Permissions.VIEW_CHANNEL),
        },
      ]);

      const result = await filterVisibleChannelsMulti('user1', [chHidden, chVisible]);

      expect(result).toEqual([chVisible]);
    });

    it('an allow override on one of the user\'s roles reveals a channel hidden by the everyone override', async () => {
      const chSecret = { id: 'ch-secret', serverId: 'srv1' };

      prismaMock.server.findMany.mockResolvedValue([{ id: 'srv1', ownerId: 'someone-else' }]);
      prismaMock.role.findMany.mockResolvedValue([
        {
          id: 'ev1',
          serverId: 'srv1',
          permissions: permissionsToString(Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES),
        },
      ]);
      prismaMock.memberRole.findMany.mockResolvedValue([
        { serverId: 'srv1', roleId: 'roleA', role: { permissions: permissionsToString(0n) } },
      ]);
      prismaMock.channelPermissionOverride.findMany.mockResolvedValue([
        {
          channelId: 'ch-secret',
          roleId: 'ev1',
          allow: permissionsToString(0n),
          deny: permissionsToString(Permissions.VIEW_CHANNEL),
        },
        {
          channelId: 'ch-secret',
          roleId: 'roleA',
          allow: permissionsToString(Permissions.VIEW_CHANNEL),
          deny: permissionsToString(0n),
        },
      ]);

      const result = await filterVisibleChannelsMulti('user1', [chSecret]);

      expect(result).toEqual([chSecret]);
    });

    it('multi-server input issues exactly ONE call to each of the 4 batched queries', async () => {
      prismaMock.server.findMany.mockResolvedValue([
        { id: 's1', ownerId: 'other' },
        { id: 's2', ownerId: 'other' },
        { id: 's3', ownerId: 'other' },
      ]);
      prismaMock.role.findMany.mockResolvedValue([]);
      prismaMock.memberRole.findMany.mockResolvedValue([]);
      prismaMock.channelPermissionOverride.findMany.mockResolvedValue([]);

      const channels = [
        { id: 'c1', serverId: 's1' },
        { id: 'c2', serverId: 's2' },
        { id: 'c3', serverId: 's3' },
        { id: 'c4', serverId: 's1' },
      ];
      const result = await filterVisibleChannelsMulti('user1', channels);

      // No everyone role → DEFAULT_EVERYONE_PERMISSIONS (includes VIEW_CHANNEL)
      expect(result).toEqual(channels);
      expect(prismaMock.server.findMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.role.findMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.memberRole.findMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.channelPermissionOverride.findMany).toHaveBeenCalledTimes(1);
      // The 5th (secure-membership) query only runs when secure channels exist
      expect(prismaMock.channelMember.findMany).not.toHaveBeenCalled();
    });

    it('empty channels input returns [] without any queries', async () => {
      const result = await filterVisibleChannelsMulti('user1', []);

      expect(result).toEqual([]);
      expect(prismaMock.server.findMany).not.toHaveBeenCalled();
      expect(prismaMock.role.findMany).not.toHaveBeenCalled();
      expect(prismaMock.memberRole.findMany).not.toHaveBeenCalled();
      expect(prismaMock.channelPermissionOverride.findMany).not.toHaveBeenCalled();
    });

    // ── secure channels: hidden from owner/ADMIN, shown only to members ──

    describe('secure channels', () => {
      it('hides a secure channel from the SERVER OWNER who is not a member', async () => {
        const chPlain = { id: 'ch-plain', serverId: 'srv1', secure: false };
        const chSecure = { id: 'ch-secure', serverId: 'srv1', secure: true };

        prismaMock.server.findMany.mockResolvedValue([{ id: 'srv1', ownerId: 'user1' }]);
        prismaMock.role.findMany.mockResolvedValue([]);
        prismaMock.memberRole.findMany.mockResolvedValue([]);
        prismaMock.channelPermissionOverride.findMany.mockResolvedValue([]);
        prismaMock.channelMember.findMany.mockResolvedValue([]);

        const result = await filterVisibleChannelsMulti('user1', [chPlain, chSecure]);

        expect(result).toEqual([chPlain]);
      });

      it('hides a secure channel from an ADMINISTRATOR who is not a member', async () => {
        const chSecure = { id: 'ch-secure', serverId: 'srv1', secure: true };

        prismaMock.server.findMany.mockResolvedValue([{ id: 'srv1', ownerId: 'other' }]);
        prismaMock.role.findMany.mockResolvedValue([]);
        prismaMock.memberRole.findMany.mockResolvedValue([
          {
            serverId: 'srv1',
            roleId: 'admin-role',
            role: { permissions: permissionsToString(Permissions.ADMINISTRATOR) },
          },
        ]);
        prismaMock.channelPermissionOverride.findMany.mockResolvedValue([]);
        prismaMock.channelMember.findMany.mockResolvedValue([]);

        const result = await filterVisibleChannelsMulti('user1', [chSecure]);

        expect(result).toEqual([]);
      });

      it('shows a secure channel to a channel member (even a plain member with no roles)', async () => {
        const chSecure = { id: 'ch-secure', serverId: 'srv1', secure: true };
        const chSecureOther = { id: 'ch-secure-2', serverId: 'srv1', secure: true };

        prismaMock.server.findMany.mockResolvedValue([{ id: 'srv1', ownerId: 'other' }]);
        prismaMock.role.findMany.mockResolvedValue([]);
        prismaMock.memberRole.findMany.mockResolvedValue([]);
        prismaMock.channelPermissionOverride.findMany.mockResolvedValue([]);
        prismaMock.channelMember.findMany.mockResolvedValue([{ channelId: 'ch-secure' }]);

        const result = await filterVisibleChannelsMulti('user1', [chSecure, chSecureOther]);

        expect(result).toEqual([chSecure]);
        // Membership query is scoped to this user and the secure ids only
        expect(prismaMock.channelMember.findMany).toHaveBeenCalledWith({
          where: { userId: 'user1', channelId: { in: ['ch-secure', 'ch-secure-2'] } },
          select: { channelId: true },
        });
      });
    });
  });

  // ── filterVisibleChannels (single-server variant, secure handling) ─────

  describe('filterVisibleChannels — secure channels', () => {
    it('owner: all plaintext channels, secure only where member', async () => {
      const chPlain = { id: 'ch-plain', secure: false };
      const chMine = { id: 'ch-mine', secure: true };
      const chTheirs = { id: 'ch-theirs', secure: true };

      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'user1' });
      prismaMock.channelMember.findMany.mockResolvedValue([{ channelId: 'ch-mine' }]);

      const result = await filterVisibleChannels('user1', 'srv1', [chPlain, chMine, chTheirs]);

      expect(result).toEqual([chPlain, chMine]);
      // Owner fast path must not skip the secure filter, but must still skip
      // the role machinery
      expect(prismaMock.role.findFirst).not.toHaveBeenCalled();
    });

    it('plain member: secure membership decides, override math untouched by secure rows', async () => {
      const chPlain = { id: 'ch-plain', secure: false };
      const chSecure = { id: 'ch-secure', secure: true };

      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'other' });
      prismaMock.role.findFirst.mockResolvedValue({
        id: 'ev1',
        permissions: permissionsToString(Permissions.VIEW_CHANNEL),
      });
      prismaMock.memberRole.findMany.mockResolvedValue([]);
      prismaMock.channelPermissionOverride.findMany.mockResolvedValue([]);
      prismaMock.channelMember.findMany.mockResolvedValue([]);

      const result = await filterVisibleChannels('user1', 'srv1', [chPlain, chSecure]);

      expect(result).toEqual([chPlain]);
      // Overrides are only fetched for the plaintext partition
      expect(prismaMock.channelPermissionOverride.findMany).toHaveBeenCalledWith({
        where: { channelId: { in: ['ch-plain'] } },
      });
    });

    it('no secure channels in input → no channelMember query at all', async () => {
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'user1' });

      await filterVisibleChannels('user1', 'srv1', [{ id: 'ch1' }, { id: 'ch2' }]);

      expect(prismaMock.channelMember.findMany).not.toHaveBeenCalled();
    });
  });

  // ── getEffectivePermissions ────────────────────────────────────────────

  describe('getEffectivePermissions', () => {
    it('returns source "owner" with ALL_PERMISSIONS for the owner', async () => {
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'owner1' });

      const result = await getEffectivePermissions('owner1', 'srv1');

      expect(result.source).toBe('owner');
      expect(result.permissions).toBe(permissionsToString(ALL_PERMISSIONS));
    });

    it('returns source "computed" with base permissions for non-owner', async () => {
      const everyonePerms = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES;
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.role.findFirst.mockResolvedValue({
        permissions: permissionsToString(everyonePerms),
      });
      prismaMock.memberRole.findMany.mockResolvedValue([]);

      const result = await getEffectivePermissions('user1', 'srv1');

      expect(result.source).toBe('computed');
      expect(result.permissions).toBe(permissionsToString(everyonePerms));
    });

    it('uses channel permissions when channelId is provided', async () => {
      const everyonePerms = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES;
      // getEffectivePermissions does server.findUnique for owner check, then
      // computeUserChannelPermissions does another server.findUnique + parallel queries
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.role.findFirst.mockResolvedValueOnce({
        id: 'everyone-role-id',
        permissions: permissionsToString(everyonePerms),
      });
      prismaMock.memberRole.findMany.mockResolvedValueOnce([]);
      prismaMock.channelPermissionOverride.findMany.mockResolvedValue([
        {
          roleId: 'everyone-role-id',
          allow: permissionsToString(0n),
          deny: permissionsToString(Permissions.SEND_MESSAGES),
        },
      ]);

      const result = await getEffectivePermissions('user1', 'srv1', 'ch1');

      expect(result.source).toBe('computed');
      // SEND_MESSAGES denied at channel level
      const perms = BigInt(result.permissions);
      expect(perms & Permissions.SEND_MESSAGES).toBe(0n);
      expect(perms & Permissions.VIEW_CHANNEL).toBe(Permissions.VIEW_CHANNEL);
    });

    describe('with a channel, the channel calculation alone (a secure channel is decided by membership before the owner)', () => {
      it('the owner in a plaintext channel of the space: every bit, source "owner"', async () => {
        prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'owner1' });

        expect(await getEffectivePermissions('owner1', 'srv1', 'ch1')).toEqual({ permissions: permissionsToString(ALL_PERMISSIONS), source: 'owner' });
      });

      it('the owner in a secure channel they are not a member of: the answer of a channel that does not exist', async () => {
        prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'owner1' });
        prismaMock.channel.findUnique.mockResolvedValueOnce({ secure: true, type: 'text', serverId: 'srv1', server: { ownerId: 'owner1' } });

        const result = await getEffectivePermissions('owner1', 'srv1', 'ch-sec');

        expect(result).toEqual({ permissions: '0', source: 'computed' });
        expect(result).toEqual(NO_CHANNEL_EFFECTIVE_PERMISSIONS);
      });

      it('the owner as a member of a secure channel: what membership gives, source "computed"', async () => {
        prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'owner1' });
        prismaMock.channel.findUnique.mockResolvedValueOnce({ secure: true, type: 'text', serverId: 'srv1', server: { ownerId: 'owner1' } });
        prismaMock.channelMember.findUnique.mockResolvedValueOnce({ isCreator: false });

        expect(await getEffectivePermissions('owner1', 'srv1', 'ch-sec')).toEqual({ permissions: permissionsToString(SECURE_MEMBER_PERMISSIONS), source: 'computed' });
      });

      it('an id that names no channel of the space: the same answer for the owner and for a member', async () => {
        prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'owner1' });
        prismaMock.channel.findUnique.mockResolvedValue(null);

        expect(await getEffectivePermissions('owner1', 'srv1', 'ch-none')).toEqual(NO_CHANNEL_EFFECTIVE_PERMISSIONS);
        expect(await getEffectivePermissions('user1', 'srv1', 'ch-none')).toEqual(NO_CHANNEL_EFFECTIVE_PERMISSIONS);
      });

      it('another space\'s channel: the same answer, for the owner too', async () => {
        prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'owner1' });
        prismaMock.channel.findUnique.mockResolvedValue({ secure: false, type: 'text', serverId: 'srv2', server: { ownerId: 'owner1' } });

        expect(await getEffectivePermissions('owner1', 'srv1', 'ch-elsewhere')).toEqual(NO_CHANNEL_EFFECTIVE_PERMISSIONS);
      });

      it('an ADMINISTRATOR who is not the owner: every bit, source "computed"', async () => {
        prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'owner1' });
        prismaMock.role.findFirst.mockResolvedValueOnce({ id: 'everyone-role-id', permissions: '0' });
        prismaMock.memberRole.findMany.mockResolvedValueOnce([{ roleId: 'r-admin', role: { permissions: permissionsToString(Permissions.ADMINISTRATOR) } }]);
        prismaMock.channelPermissionOverride.findMany.mockResolvedValue([]);

        expect(await getEffectivePermissions('user1', 'srv1', 'ch1')).toEqual({ permissions: permissionsToString(ALL_PERMISSIONS), source: 'computed' });
      });
    });
  });
});

// ─── filterVisibleChannelsForUsers (F6 — batched across USERS) ──────────────

describe('filterVisibleChannelsForUsers', () => {
  const CH_PUB = { id: 'ch-pub' };
  const CH_SEC = { id: 'ch-sec', secure: true };

  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'owner' });
    prismaMock.role.findFirst.mockResolvedValue({
      id: 'everyone',
      permissions: permissionsToString(DEFAULT_EVERYONE_PERMISSIONS),
    });
    prismaMock.memberRole.findMany.mockResolvedValue([]);
    prismaMock.channelPermissionOverride.findMany.mockResolvedValue([]);
    prismaMock.channelMember.findMany.mockResolvedValue([]);
    prismaMock.serverMember.findMany.mockResolvedValue([
      { userId: 'owner' }, { userId: 'member' }, { userId: 'stranger' },
    ]);
  });

  it('issues a FIXED number of queries regardless of how many users are asked about', async () => {
    const many = Array.from({ length: 200 }, (_, i) => `u-${i}`);
    prismaMock.serverMember.findMany.mockResolvedValue(many.map((userId) => ({ userId })));

    await filterVisibleChannelsForUsers(many, 'srv', [CH_PUB, CH_SEC]);

    // 6 total: server, everyone role, memberRoles, overrides, members, secure
    expect(prismaMock.server.findUnique).toHaveBeenCalledTimes(1);
    expect(prismaMock.role.findFirst).toHaveBeenCalledTimes(1);
    expect(prismaMock.memberRole.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.channelPermissionOverride.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.serverMember.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.channelMember.findMany).toHaveBeenCalledTimes(1);
  });

  it('matches filterVisibleChannels: @everyone without VIEW_CHANNEL hides the channel', async () => {
    prismaMock.role.findFirst.mockResolvedValue({
      id: 'everyone',
      permissions: permissionsToString(Permissions.SEND_MESSAGES), // no VIEW
    });

    const result = await filterVisibleChannelsForUsers(['member'], 'srv', [CH_PUB]);

    expect([...result.get('member')!]).toEqual([]);
  });

  it('grants the channel to a member whose ROLE carries VIEW_CHANNEL', async () => {
    prismaMock.role.findFirst.mockResolvedValue({
      id: 'everyone', permissions: permissionsToString(0n),
    });
    prismaMock.memberRole.findMany.mockResolvedValue([
      { userId: 'member', roleId: 'staff', role: { permissions: permissionsToString(Permissions.VIEW_CHANNEL) } },
    ]);

    const result = await filterVisibleChannelsForUsers(['member', 'stranger'], 'srv', [CH_PUB]);

    expect([...result.get('member')!]).toEqual(['ch-pub']);
    expect([...result.get('stranger')!]).toEqual([]);
  });

  it('gives the owner every plaintext channel but NOT a secure channel they are not a member of', async () => {
    // The secure check must stay ahead of the owner fast path (§19)
    const result = await filterVisibleChannelsForUsers(['owner'], 'srv', [CH_PUB, CH_SEC]);

    expect(result.get('owner')!.has('ch-pub')).toBe(true);
    expect(result.get('owner')!.has('ch-sec')).toBe(false);
  });

  it('gives a secure channel ONLY to its ChannelMembers, per user', async () => {
    prismaMock.channelMember.findMany.mockResolvedValue([{ channelId: 'ch-sec', userId: 'member' }]);

    const result = await filterVisibleChannelsForUsers(['member', 'stranger'], 'srv', [CH_SEC]);

    expect([...result.get('member')!]).toEqual(['ch-sec']);
    expect([...result.get('stranger')!]).toEqual([]);
  });

  it('denies every plaintext channel to a user who is no longer a server member', async () => {
    prismaMock.serverMember.findMany.mockResolvedValue([]); // all left

    const result = await filterVisibleChannelsForUsers(['member'], 'srv', [CH_PUB]);

    expect([...result.get('member')!]).toEqual([]);
  });

  // The membership check used to come AFTER the secure rows were added, so a
  // ChannelMember row that outlived its ServerMember one kept the secure
  // channel visible (and its room joined by the visibility resync), unlike
  // computeUserChannelPermissions, which requires both.
  it('denies a secure channel to a user who holds its ChannelMember row but is no longer a server member', async () => {
    prismaMock.serverMember.findMany.mockResolvedValue([{ userId: 'member' }]);
    prismaMock.channelMember.findMany.mockResolvedValue([
      { channelId: 'ch-sec', userId: 'member' },
      { channelId: 'ch-sec', userId: 'departed' },
    ]);

    const result = await filterVisibleChannelsForUsers(['member', 'departed'], 'srv', [CH_PUB, CH_SEC]);

    expect([...result.get('member')!].sort()).toEqual(['ch-pub', 'ch-sec']);
    expect([...result.get('departed')!]).toEqual([]);
  });

  it('returns an empty set per user when the server is gone', async () => {
    prismaMock.server.findUnique.mockResolvedValue(null);

    const result = await filterVisibleChannelsForUsers(['a', 'b'], 'srv', [CH_PUB]);

    expect([...result.get('a')!]).toEqual([]);
    expect([...result.get('b')!]).toEqual([]);
  });

  it('honours a channel override that denies VIEW_CHANNEL to @everyone', async () => {
    prismaMock.channelPermissionOverride.findMany.mockResolvedValue([
      { channelId: 'ch-pub', roleId: 'everyone', allow: permissionsToString(0n), deny: permissionsToString(Permissions.VIEW_CHANNEL) },
    ]);

    const result = await filterVisibleChannelsForUsers(['member'], 'srv', [CH_PUB]);

    expect([...result.get('member')!]).toEqual([]);
  });
  // ── filterChannelsWithPermissions (one batched pass for a required mask) ──
  describe('filterChannelsWithPermissions', () => {
    const everyone = (bits: bigint) => ({ id: 'ev', permissions: permissionsToString(bits) });
    const deny = (channelId: string, bits: bigint) => ({ channelId, roleId: 'ev', allow: permissionsToString(0n), deny: permissionsToString(bits) });
    const BIND = Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES;

    beforeEach(() => {
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.memberRole.findMany.mockResolvedValue([]);
      prismaMock.channelMember.findMany.mockResolvedValue([]);
    });

    it('keeps the channels where EVERY bit of the mask holds: a SEND deny drops a channel for VIEW | SEND but not for VIEW alone', async () => {
      prismaMock.role.findFirst.mockResolvedValue(everyone(BIND));
      prismaMock.channelPermissionOverride.findMany.mockResolvedValue([
        deny('ro', Permissions.SEND_MESSAGES),
        deny('hidden', Permissions.VIEW_CHANNEL),
      ]);
      const channels = [{ id: 'general' }, { id: 'ro' }, { id: 'hidden' }];

      expect(await filterChannelsWithPermissions('user1', 'srv1', channels, BIND)).toEqual([{ id: 'general' }]);
      expect(await filterChannelsWithPermissions('user1', 'srv1', channels, Permissions.VIEW_CHANNEL)).toEqual([{ id: 'general' }, { id: 'ro' }]);
      // the VIEW-only answer IS filterVisibleChannels
      expect(await filterVisibleChannels('user1', 'srv1', channels)).toEqual([{ id: 'general' }, { id: 'ro' }]);
    });

    it('costs the same fixed queries whatever the channel count (no per-channel permission computation)', async () => {
      prismaMock.role.findFirst.mockResolvedValue(everyone(BIND));
      prismaMock.channelPermissionOverride.findMany.mockResolvedValue([]);
      const channels = Array.from({ length: 40 }, (_v, i) => ({ id: `ch-${i}` }));
      const result = await filterChannelsWithPermissions('user1', 'srv1', channels, BIND);
      expect(result).toHaveLength(40);
      expect(prismaMock.channelPermissionOverride.findMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.memberRole.findMany).toHaveBeenCalledTimes(1);
      expect(prismaMock.channel.findUnique).not.toHaveBeenCalled();
    });

    it('the owner and an ADMINISTRATOR pass every plaintext channel for any mask', async () => {
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'user1' });
      expect(await filterChannelsWithPermissions('user1', 'srv1', [{ id: 'a' }, { id: 'b' }], BIND | Permissions.MANAGE_WEBHOOKS)).toEqual([{ id: 'a' }, { id: 'b' }]);

      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'someone-else' });
      prismaMock.role.findFirst.mockResolvedValue(everyone(0n));
      prismaMock.memberRole.findMany.mockResolvedValue([{ roleId: 'adm', role: { id: 'adm', permissions: permissionsToString(Permissions.ADMINISTRATOR) } }]);
      expect(await filterChannelsWithPermissions('user1', 'srv1', [{ id: 'a' }], BIND)).toEqual([{ id: 'a' }]);
    });

    it('a secure channel needs membership, and a mask within what a secure member holds: VIEW | SEND passes, MANAGE_MESSAGES does not', async () => {
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'user1' });
      prismaMock.channelMember.findMany.mockResolvedValue([{ channelId: 'vault' }]);
      const channels = [{ id: 'vault', secure: true }, { id: 'locked', secure: true }, { id: 'plain', secure: false }];

      expect(await filterChannelsWithPermissions('user1', 'srv1', channels, BIND)).toEqual([{ id: 'vault', secure: true }, { id: 'plain', secure: false }]);
      expect(await filterChannelsWithPermissions('user1', 'srv1', channels, Permissions.MANAGE_MESSAGES)).toEqual([{ id: 'plain', secure: false }]);
    });

    it('a secure VOICE channel holds the voice member set: VIEW | CONNECT passes, VIEW | SEND does not; a text one the reverse', async () => {
      prismaMock.server.findUnique.mockResolvedValue({ ownerId: 'user1' });
      prismaMock.channelMember.findMany.mockResolvedValue([{ channelId: 'sv' }, { channelId: 'st' }]);
      const channels = [{ id: 'sv', secure: true, type: 'voice' }, { id: 'st', secure: true, type: 'text' }];
      expect(await filterChannelsWithPermissions('user1', 'srv1', channels, Permissions.VIEW_CHANNEL | Permissions.CONNECT)).toEqual([channels[0]]);
      expect(await filterChannelsWithPermissions('user1', 'srv1', channels, Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES)).toEqual([channels[1]]);
      expect(await filterChannelsWithPermissions('user1', 'srv1', channels, Permissions.VIEW_CHANNEL)).toEqual(channels);
    });

    it('a role ALLOW override grants a bit @everyone lacks, under a mask (override aggregation)', async () => {
      prismaMock.role.findFirst.mockResolvedValue(everyone(Permissions.VIEW_CHANNEL));
      prismaMock.memberRole.findMany.mockResolvedValue([{ roleId: 'mods', role: { id: 'mods', permissions: permissionsToString(Permissions.VIEW_CHANNEL) } }]);
      prismaMock.channelPermissionOverride.findMany.mockResolvedValue([
        { channelId: 'ann', roleId: 'mods', allow: permissionsToString(Permissions.SEND_MESSAGES), deny: permissionsToString(0n) },
      ]);
      const channels = [{ id: 'ann' }, { id: 'general' }];
      expect(await filterChannelsWithPermissions('user1', 'srv1', channels, BIND)).toEqual([{ id: 'ann' }]);
    });

    it('an ADMINISTRATOR is not a member of a secure channel they were not invited to, whatever the mask', async () => {
      prismaMock.role.findFirst.mockResolvedValue(everyone(0n));
      prismaMock.memberRole.findMany.mockResolvedValue([{ roleId: 'adm', role: { id: 'adm', permissions: permissionsToString(Permissions.ADMINISTRATOR) } }]);
      const channels = [{ id: 'vault', secure: true }, { id: 'plain' }];
      expect(await filterChannelsWithPermissions('user1', 'srv1', channels, Permissions.VIEW_CHANNEL)).toEqual([{ id: 'plain' }]);
    });

    it('a missing server answers nothing', async () => {
      prismaMock.server.findUnique.mockResolvedValue(null);
      expect(await filterChannelsWithPermissions('user1', 'srv-gone', [{ id: 'a' }], BIND)).toEqual([]);
    });
  });
});
