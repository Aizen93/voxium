import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { OwnedServerInfo } from '../../stores/adminStore';

/**
 * The owned-servers panel of the user detail: what each server the user
 * owns shows in Explore (description, tags) and whether it is there.
 */

const store = vi.hoisted(() => ({
  selectedUser: null as Record<string, unknown> | null,
  fetchUserDetail: vi.fn(),
  fetchUserOwnedServers: vi.fn(),
  banUser: vi.fn(),
  unbanUser: vi.fn(),
  deleteUser: vi.fn(),
  updateUserRole: vi.fn(),
  toggleSupporter: vi.fn(),
}));
vi.mock('../../stores/adminStore', () => ({ useAdminStore: Object.assign(() => store, { getState: () => store }) }));
// The viewer's role: admin unless a test raises it (only a superadmin sees Promote)
const viewer = vi.hoisted(() => ({ role: 'admin' }));
vi.mock('../../stores/authStore', () => ({
  useAuthStore: (selector: (s: { user: { role: string } }) => unknown) => selector({ user: { role: viewer.role } }),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('../../stores/toastStore', () => ({ toast }));

import { AdminUserDetail } from '../../components/AdminUserDetail';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const USER = {
  id: 'u-1', username: 'owner1', displayName: 'Owner One', email: 'o@example.com', role: 'user', status: 'offline',
  createdAt: '2026-10-01T00:00:00.000Z', emailVerified: true, emailVerifiedAt: null, bannedAt: null, banReason: null,
  isSupporter: false, supporterTier: null, _count: { messages: 0, memberships: 2, ownedServers: 2 }, ipRecords: [],
};
function owned(over: Partial<OwnedServerInfo>): OwnedServerInfo {
  return {
    id: 's', name: 'Server', iconUrl: null, memberCount: 1, members: [], description: null, tags: [], discoverable: true,
    discoveryListed: true, joinMode: 'approval', featuredAt: null, discoveryBlockedAt: null, invitesLocked: false, ownerBannedAt: null, ...over,
  };
}

let container: HTMLDivElement;
let root: Root;
const q = (sel: string) => document.body.querySelector(sel) as HTMLElement | null;
const qa = (sel: string) => Array.from(document.body.querySelectorAll(sel)) as HTMLElement[];

async function render() {
  await act(async () => { root.render(<AdminUserDetail userId="u-1" onBack={() => {}} />); });
}

beforeEach(() => {
  vi.clearAllMocks();
  viewer.role = 'admin';
  store.selectedUser = USER;
  store.fetchUserOwnedServers.mockResolvedValue([
    owned({ id: 's-1', name: 'Raid Night', memberCount: 12, description: 'EU evenings, no drama.', tags: ['gaming', 'esports'], joinMode: 'open' }),
    owned({ id: 's-2', name: 'Quiet Corner', memberCount: 1, discoverable: false, discoveryListed: false }),
  ]);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('AdminUserDetail — owned servers', () => {
  it('lists each owned server with its member count, directory chips, description and tags', async () => {
    await render();
    expect(store.fetchUserOwnedServers).toHaveBeenCalledWith('u-1');
    expect(q('[data-testid="owned-servers-panel"]')).not.toBeNull();
    const rows = qa('[data-testid="owned-server-row"]');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('Raid Night');
    expect(rows[0].textContent).toContain('12 members');
    expect(rows[0].querySelector('[data-testid="directory-chip-listed"]')).not.toBeNull();
    expect(rows[0].querySelector('[data-testid="directory-join-mode"]')!.textContent).toBe('open join');
    expect(rows[0].querySelector('[data-testid="owned-server-description"]')!.textContent).toBe('EU evenings, no drama.');
    expect(rows[0].querySelector('[data-testid="owned-server-tags"]')!.textContent).toBe('gamingesports');

    expect(rows[1].textContent).toContain('1 member');
    expect(rows[1].querySelector('[data-testid="directory-chip-hidden"]')).not.toBeNull();
    expect(rows[1].querySelector('[data-testid="owned-server-description"]')!.textContent).toBe('No description');
    expect(rows[1].querySelector('[data-testid="owned-server-tags"]')).toBeNull();
  });

  it('reloads the panel after a ban and after an unban (the owner ban is a listing input)', async () => {
    store.banUser.mockResolvedValue(undefined);
    store.unbanUser.mockResolvedValue(undefined);
    await render();
    expect(store.fetchUserOwnedServers).toHaveBeenCalledTimes(1);
    const buttonByText = (text: string) => qa('button').find((b) => b.textContent?.trim() === text) as HTMLButtonElement;
    await act(async () => { buttonByText('Ban User').click(); });
    store.fetchUserOwnedServers.mockResolvedValue([owned({ id: 's-1', name: 'Raid Night', discoveryListed: false, ownerBannedAt: '2026-10-11T00:00:00.000Z' })]);
    await act(async () => { buttonByText('Ban').click(); });
    expect(store.banUser).toHaveBeenCalledWith('u-1', undefined, false);
    expect(store.fetchUserOwnedServers).toHaveBeenCalledTimes(2);
    expect(q('[data-testid="directory-chip-hidden-owner-banned"]')).not.toBeNull();

    store.selectedUser = { ...USER, bannedAt: '2026-10-11T00:00:00.000Z' };
    await act(async () => { root.render(<AdminUserDetail userId="u-1" onBack={() => {}} />); });
    await act(async () => { buttonByText('Unban').click(); });
    store.fetchUserOwnedServers.mockResolvedValue([owned({ id: 's-1', name: 'Raid Night' })]);
    await act(async () => { qa('.fixed button').find((b) => b.textContent?.trim() === 'Unban')!.click(); });
    expect(store.unbanUser).toHaveBeenCalledWith('u-1');
    expect(store.fetchUserOwnedServers).toHaveBeenCalledTimes(3);
    expect(q('[data-testid="directory-chip-listed"]')).not.toBeNull();
  });

  it('shows no panel when the user owns nothing', async () => {
    store.fetchUserOwnedServers.mockResolvedValue([]);
    await render();
    expect(q('[data-testid="owned-servers-panel"]')).toBeNull();
  });

  it('a failed load is reported, not swallowed', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    store.fetchUserOwnedServers.mockRejectedValue(new Error('boom'));
    await render();
    expect(toast.error).toHaveBeenCalledWith('Failed to load owned servers');
    // the message only, never the error object (an axios one carries the request headers)
    expect(spy).toHaveBeenCalledWith('Failed to load owned servers:', 'boom');
    expect(q('[data-testid="owned-servers-panel"]')).toBeNull();
    spy.mockRestore();
  });
});

describe('AdminUserDetail — promote confirmation', () => {
  it('does not promise "full access": role changes, infrastructure and acting on other admins stay superadmin-only', async () => {
    viewer.role = 'superadmin';
    await render();
    const promote = qa('button').find((b) => b.textContent?.includes('Promote to Admin'));
    expect(promote, 'a superadmin sees Promote to Admin').toBeDefined();
    await act(async () => { promote!.click(); });
    const text = document.body.textContent ?? '';
    expect(text).toContain('Promote "owner1" to admin?');
    expect(text).not.toMatch(/full access/i);
    expect(text).toMatch(/changing roles, managing infrastructure servers and banning or deleting other admins stay superadmin-only/);
  });

  it('an admin viewer is not offered Promote at all', async () => {
    await render();
    expect(qa('button').some((b) => b.textContent?.includes('Promote to Admin'))).toBe(false);
  });
});

describe('AdminUserDetail — ban and delete only where the server allows them', () => {
  // routes/admin.ts: an admin may ban or delete members only; a superadmin
  // anyone but another superadmin. The buttons used to show regardless and
  // fail with a generic error.
  const buttonTexts = () => qa('button').map((b) => b.textContent?.trim());

  it('an admin viewing another admin sees neither button, with the reason', async () => {
    viewer.role = 'admin';
    store.selectedUser = { ...USER, role: 'admin' };
    await render();
    expect(buttonTexts()).not.toContain('Ban User');
    expect(buttonTexts()).not.toContain('Delete User');
    expect(document.body.textContent).toContain('Only a superadmin can ban or delete an admin.');
  });

  it('a superadmin viewing an admin sees both; viewing a superadmin sees neither', async () => {
    viewer.role = 'superadmin';
    store.selectedUser = { ...USER, role: 'admin' };
    await render();
    expect(buttonTexts()).toContain('Ban User');
    expect(buttonTexts()).toContain('Delete User');

    // a superadmin target has no action row at all (pre-existing guard)
    store.selectedUser = { ...USER, role: 'superadmin' };
    await act(async () => { root.render(<AdminUserDetail userId="u-1" onBack={() => {}} />); });
    expect(buttonTexts()).not.toContain('Ban User');
    expect(buttonTexts()).not.toContain('Delete User');
  });

  it('an admin viewing a member still sees both', async () => {
    viewer.role = 'admin';
    await render();
    expect(buttonTexts()).toContain('Ban User');
    expect(buttonTexts()).toContain('Delete User');
  });
});

describe('AdminUserDetail — deleting an account asks for its username', () => {
  const press = async (label: string) => {
    const b = qa('button').find((x) => x.textContent?.trim() === label)!;
    await act(async () => { b.click(); });
  };
  const typeInto = async (value: string) => {
    const input = q('input[type="text"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const confirmButton = () => qa('[role="dialog"] button').find((x) => x.textContent?.trim() === 'Delete') as HTMLButtonElement;

  beforeEach(() => {
    store.fetchUserOwnedServers.mockResolvedValue([]);
    store.deleteUser.mockResolvedValue(undefined);
    store.selectedUser = { ...USER, _count: { messages: 0, memberships: 2, ownedServers: 0 } };
  });

  it('keeps Delete disabled until the username is typed, then deletes once with the account id', async () => {
    await render();
    await press('Delete User');
    expect(confirmButton().disabled).toBe(true);
    await act(async () => { confirmButton().click(); });
    expect(store.deleteUser).not.toHaveBeenCalled();
    await typeInto('Owner1');
    expect(confirmButton().disabled).toBe(true);
    await typeInto('owner1');
    expect(confirmButton().disabled).toBe(false);
    await act(async () => { confirmButton().click(); });
    expect(store.deleteUser).toHaveBeenCalledTimes(1);
    expect(store.deleteUser).toHaveBeenCalledWith('u-1');
  });
});

describe('AdminUserDetail — the ban dialog sends one request at a time', () => {
  const press = async (label: string) => {
    const b = qa('button').find((x) => x.textContent?.trim() === label)!;
    await act(async () => { b.click(); });
  };
  const banButton = () => qa('button').find((x) => x.textContent?.trim() === 'Ban') as HTMLButtonElement;

  beforeEach(() => {
    store.fetchUserOwnedServers.mockResolvedValue([]);
    store.selectedUser = { ...USER, _count: { messages: 0, memberships: 2, ownedServers: 0 } };
  });

  it('two clicks while the first ban is out send one request; the button stays mounted, focused and aria-disabled; Cancel works', async () => {
    let release!: () => void;
    store.banUser.mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
    await render();
    await press('Ban User');
    const button = banButton();
    button.focus();
    await act(async () => { button.click(); });
    await act(async () => { button.click(); });
    expect(store.banUser).toHaveBeenCalledTimes(1);
    expect(banButton()).toBe(button);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(button);
    expect(qa('button').some((x) => x.textContent?.trim() === 'Cancel')).toBe(true);
    await act(async () => { release(); });
    expect(toast.success).toHaveBeenCalledWith('User banned');
  });

  it('after a failure (a timeout) the button works again and a second ban can go out', async () => {
    store.banUser.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(undefined);
    await render();
    await press('Ban User');
    await act(async () => { banButton().click(); });
    expect(toast.error).toHaveBeenCalled();
    expect(banButton().getAttribute('aria-disabled')).toBe('false');
    await act(async () => { banButton().click(); });
    expect(store.banUser).toHaveBeenCalledTimes(2);
  });
});
