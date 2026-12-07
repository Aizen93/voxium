import { create } from 'zustand';
import { api } from '../services/api';
import { API_LONG_WORK_TIMEOUT_MS } from '../services/apiTimeouts';
import { getSocket, onSocketReconnect } from '../services/socket';
import { toast } from '../stores/toastStore';
import { apiErrorMessage, logMessage } from '../utils/apiError';
import type { AdminWebhook, ServerJoinMode, AdminUser, AdminIpRecord, AdminServer, AdminServerExport, BanRecord, IpBanRecord, AdminDashboardStats, AdminMetricsSnapshot, StorageStats, StorageFile, StorageTopUploader, AuditLogEntry, Announcement, AnnouncementLegalDoc, Report, SupportTicket, SupportMessageData, GeoStat, SfuStats, SfuMediaCounts, ResourceLimits, ServerResourceLimits, InfraServer, AdminJob, AdminJobRun, AdminJobRunsPage, JobMode } from '@voxium/shared';

// Untyped socket interface for admin-specific events not in the shared event maps
interface AdminSocket {
  emit(ev: string, ...args: unknown[]): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(ev: string, fn: (...args: any[]) => void): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  off(ev: string, fn: (...args: any[]) => void): void;
}

// Module-level refs for metrics subscription cleanup
let metricsHandler: ((data: AdminMetricsSnapshot) => void) | null = null;
let metricsReconnectUnsub: (() => void) | null = null;
let metricsRetryTimer: ReturnType<typeof setInterval> | null = null;

// The server list has two fetch triggers (Search and "Listed only") plus the
// refetch after a curation: only the latest request may paint the table.
let serversFetchSeq = 0;

// The webhooks modal refetches after every action and can be reopened on
// another server: only the latest list request may paint it.
let serverWebhooksFetchSeq = 0;

// A job's history: a first page asked again while an earlier one is out (a
// row closed and opened, a switch) must not be overwritten by the older answer
const jobRunsFetchSeq = new Map<string, number>();
// The job list: one number, bumped when a list is ASKED for and when a switch is ANSWERED, so
// an answer older than a later request, or older than a switch's answer, is not applied
let jobsSeq = 0;

/** One job's history as the Jobs page holds it: newest first, then each page appended. */
export interface JobRunsState {
  runs: AdminJobRun[];
  nextCursor: string | null;
  loading: boolean;
  /** The last request failed (the page says so instead of an empty history). */
  error: boolean;
}

const EMPTY_JOB_RUNS: JobRunsState = { runs: [], nextCursor: null, loading: false, error: false };

// Module-level refs for reports subscription cleanup
let reportsHandler: ((data: { total: number }) => void) | null = null;
let reportsReconnectUnsub: (() => void) | null = null;

// Module-level refs for support subscription cleanup
let supportTicketHandler: ((data: { total: number }) => void) | null = null;
let supportMessageHandler: ((msg: SupportMessageData) => void) | null = null;
let supportStatusHandler: ((data: { ticketId: string; status: string; claimedById?: string; claimedByUsername?: string }) => void) | null = null;
let supportReconnectUnsub: (() => void) | null = null;

/** What POST /admin/storage/cleanup-orphans answers. `skipped` is set when the
 *  sweep REFUSED (nothing deleted) — the UI must not read that as success. */
export interface OrphanCleanupResult {
  found: number;
  deleted: number;
  scanned?: number;
  withinGrace?: number;
  notOurs?: number;
  dryRun?: boolean;
  skipped?: 'over-cap' | 'over-fraction' | null;
}

export interface OwnedServerInfo {
  id: string;
  name: string;
  iconUrl: string | null;
  memberCount: number;
  members: Array<{ userId: string; username: string; displayName: string; role: string }>;
  // Directory state (server discovery): what this owner shows in Explore
  description: string | null;
  tags: string[];
  discoverable: boolean;
  discoveryListed: boolean;
  joinMode: ServerJoinMode;
  featuredAt: string | null;
  discoveryBlockedAt: string | null;
  invitesLocked: boolean;
  ownerBannedAt: string | null;
}

/** What PATCH /admin/servers/:id/discovery answers: the curation inputs and the recomputed listing. */
export type ServerDiscoveryState = Pick<AdminServer, 'id' | 'discoverable' | 'discoveryListed' | 'featuredAt' | 'discoveryBlockedAt'>;

export interface ServerAction {
  serverId: string;
  action: 'transfer' | 'delete';
  newOwnerId?: string;
}

interface AdminState {
  // Dashboard
  stats: AdminDashboardStats | null;
  liveMetrics: AdminMetricsSnapshot | null;
  signupData: Array<{ day: string; count: number }>;
  messagesData: Array<{ hour: string; count: number }>;
  serverGrowthData: Array<{ day: string; count: number }>;
  topServers: Array<{ id: string; name: string; messageCount: number; memberCount: number }>;
  geoStats: GeoStat[];

  // Users
  users: AdminUser[];
  usersTotal: number;
  usersPage: number;
  usersSearch: string;
  usersFilter: string;
  usersSort: string;
  selectedUser: (AdminUser & { ipRecords?: AdminIpRecord[]; _count?: Record<string, number> }) | null;

  // Servers
  servers: AdminServer[];
  serversTotal: number;
  /** "Listed only": narrow the server list to what currently appears in Explore. */
  serversListedOnly: boolean;
  serversPage: number;
  serversSearch: string;

  // Bans
  bans: BanRecord[];
  bansTotal: number;
  bansPage: number;
  ipBans: IpBanRecord[];
  ipBansTotal: number;
  ipBansPage: number;

  // Storage
  storageStats: StorageStats | null;
  storageFiles: StorageFile[];
  storageFilesTotal: number;
  storageFilesPage: number;
  storageFilter: string;
  topUploaders: StorageTopUploader[];

  // Announcements
  announcements: Announcement[];
  announcementsTotal: number;
  announcementsPage: number;
  announcementsFilter: string;

  // Reports
  reports: Report[];
  reportsTotal: number;
  reportsPage: number;
  reportsFilter: string;

  // Audit Logs
  auditLogs: AuditLogEntry[];
  auditLogsTotal: number;
  auditLogsPage: number;
  auditLogsFilter: string;
  auditLogsSearch: string;

  // Support
  supportTickets: SupportTicket[];
  supportTicketsTotal: number;
  supportTicketsPage: number;
  supportTicketsFilter: string;
  activeTicket: SupportTicket | null;
  activeTicketMessages: SupportMessageData[];

  // Feature Flags
  featureFlags: Array<{
    name: string;
    label: string;
    description: string;
    enabled: boolean;
    isCustom: boolean;
  }>;

  // Rate Limits
  rateLimits: Array<{
    name: string;
    label: string;
    keyType: 'ip' | 'subnet' | 'userId' | 'account' | 'inbox' | 'domain' | 'webhook';
    keyPrefix: string;
    points: number;
    duration: number;
    blockDuration: number;
    isCustom: boolean;
  }>;

  // Infrastructure Servers
  infraServers: InfraServer[];

  // SFU
  sfuStats: (SfuStats & SfuMediaCounts) | null;

  // Resource Limits
  globalLimits: ResourceLimits | null;
  serverLimits: ServerResourceLimits | null;
  serverLimitsServerId: string | null;

  // Webhooks of one server (moderation modal). Never a token: the API has none to send.
  serverWebhooks: AdminWebhook[];
  /** Whose webhooks `serverWebhooks` holds or is loading (null before the first request). */
  serverWebhooksServerId: string | null;
  serverWebhooksLoading: boolean;
  /** The last list request failed (the modal shows it instead of an empty list). */
  serverWebhooksError: boolean;

  // Scheduled jobs: the registry as GET /admin/jobs lists it, null before the first answer
  jobs: AdminJob[] | null;
  /** The last list request failed. */
  jobsError: boolean;
  /** The history of each job opened, by its name. */
  jobRuns: Record<string, JobRunsState>;

  // Loading
  loading: boolean;

  // Actions
  fetchStats: () => Promise<void>;
  fetchSignups: (days?: number) => Promise<void>;
  fetchMessagesPerHour: (hours?: number) => Promise<void>;
  fetchServerGrowth: (days?: number) => Promise<void>;
  fetchTopServers: (limit?: number) => Promise<void>;
  fetchGeoStats: () => Promise<void>;
  fetchSfuStats: () => Promise<void>;
  fetchLiveMetrics: () => Promise<void>;
  subscribeMetrics: () => void;
  unsubscribeMetrics: () => void;

  fetchUsers: (page?: number) => Promise<void>;
  setUsersSearch: (search: string) => void;
  setUsersFilter: (filter: string) => void;
  setUsersSort: (sort: string) => void;
  fetchUserDetail: (userId: string) => Promise<void>;
  clearSelectedUser: () => void;
  banUser: (userId: string, reason?: string, banIps?: boolean) => Promise<void>;
  unbanUser: (userId: string) => Promise<void>;
  deleteUser: (userId: string) => Promise<void>;
  fetchUserOwnedServers: (userId: string) => Promise<OwnedServerInfo[]>;
  deleteUserWithTransfers: (userId: string, serverActions: ServerAction[]) => Promise<void>;
  updateUserRole: (userId: string, role: 'user' | 'admin') => Promise<void>;
  toggleSupporter: (userId: string, isSupporter: boolean, supporterTier?: string | null) => Promise<void>;

  fetchServers: (page?: number) => Promise<void>;
  setServersSearch: (search: string) => void;
  setServersListedOnly: (listedOnly: boolean) => void;
  /** Directory curation: feature / unfeature, block / unblock (audited server-side). */
  setServerDiscovery: (serverId: string, patch: { featured?: boolean; blocked?: boolean }) => Promise<ServerDiscoveryState>;
  deleteServer: (serverId: string) => Promise<void>;

  fetchBans: (page?: number) => Promise<void>;
  fetchIpBans: (page?: number) => Promise<void>;
  addIpBan: (ip: string, reason?: string) => Promise<void>;
  removeIpBan: (id: string) => Promise<void>;

  fetchAnnouncements: (page?: number) => Promise<void>;
  setAnnouncementsFilter: (filter: string) => void;
  createAnnouncement: (data: { title: string; content: string; type: string; scope: string; serverIds?: string[]; expiresAt?: string; legalDoc?: AnnouncementLegalDoc; publish?: boolean }) => Promise<void>;
  publishAnnouncement: (id: string) => Promise<void>;
  deleteAnnouncement: (id: string) => Promise<void>;

  fetchReports: (page?: number) => Promise<void>;
  setReportsFilter: (filter: string) => void;
  /** Resolve / dismiss: toast and log a failure, and resolve false (true on success) instead of throwing. */
  resolveReport: (id: string, data: { resolution: string; action?: 'ban'; deleteMessage?: boolean }) => Promise<boolean>;
  dismissReport: (id: string) => Promise<boolean>;
  subscribeReports: () => void;
  unsubscribeReports: () => void;

  fetchAuditLogs: (page?: number) => Promise<void>;
  setAuditLogsFilter: (filter: string) => void;
  setAuditLogsSearch: (search: string) => void;

  fetchSupportTickets: (page?: number) => Promise<void>;
  setSupportTicketsFilter: (filter: string) => void;
  /** Claim / close / reply: toast and log a failure, and resolve false (true on success) instead of throwing. */
  claimTicket: (id: string) => Promise<boolean>;
  fetchTicketMessages: (id: string) => Promise<void>;
  sendTicketMessage: (id: string, content: string) => Promise<boolean>;
  closeTicket: (id: string) => Promise<boolean>;
  setActiveTicket: (ticket: SupportTicket | null) => void;
  subscribeSupport: () => void;
  unsubscribeSupport: () => void;

  fetchJobs: () => Promise<void>;
  /** The first page of a job's history, or with `more` the next one after what is held. */
  fetchJobRuns: (name: string, more?: boolean) => Promise<void>;
  /** Superadmin only (the server refuses the others): toast and log a failure, and resolve false (true on success) instead of throwing. */
  setJobMode: (name: string, mode: JobMode) => Promise<boolean>;

  fetchFeatureFlags: () => Promise<void>;
  updateFeatureFlag: (name: string, enabled: boolean) => Promise<void>;
  resetFeatureFlag: (name: string) => Promise<void>;

  fetchRateLimits: () => Promise<void>;
  updateRateLimit: (name: string, updates: { points?: number; duration?: number; blockDuration?: number }) => Promise<void>;
  resetRateLimit: (name: string) => Promise<void>;
  clearUserRateLimits: (key: string) => Promise<number>;

  fetchGlobalLimits: () => Promise<void>;
  updateGlobalLimits: (limits: Partial<ResourceLimits>) => Promise<void>;
  fetchServerLimits: (serverId: string) => Promise<void>;
  updateServerLimits: (serverId: string, limits: Partial<ServerResourceLimits>) => Promise<void>;
  resetServerLimits: (serverId: string) => Promise<void>;

  /** Every webhook of the server (no channel filter: platform admins see all). */
  fetchServerWebhooks: (serverId: string) => Promise<void>;
  /** Disable / enable (audited server-side); toasts, then refetches the open list. */
  setServerWebhookEnabled: (webhookId: string, enabled: boolean) => Promise<void>;
  /** Delete, with `purge` also every message it posted (audited); toasts, then refetches. */
  deleteServerWebhook: (webhookId: string, purge: boolean) => Promise<void>;

  fetchStorageStats: () => Promise<void>;
  fetchTopUploaders: () => Promise<void>;
  fetchStorageFiles: (page?: number) => Promise<void>;
  setStorageFilter: (filter: string) => void;
  deleteStorageFile: (key: string) => Promise<void>;
  cleanupOrphans: () => Promise<OrphanCleanupResult>;

  // Infrastructure Servers
  fetchInfraServers: () => Promise<void>;
  createInfraServer: (data: Omit<InfraServer, 'id' | 'createdAt'>) => Promise<void>;
  updateInfraServer: (id: string, data: Partial<Omit<InfraServer, 'id' | 'createdAt'>>) => Promise<void>;
  deleteInfraServer: (id: string) => Promise<void>;

  // Export
  exportUsers: () => Promise<AdminUser[]>;
  exportServers: () => Promise<AdminServerExport[]>;
  exportBans: () => Promise<BanRecord[]>;
  exportIpBans: () => Promise<IpBanRecord[]>;
}

/**
 * The write has answered and its success stands: the refetch that follows
 * only brings a list up to date, so a failure of it (a timeout included) is
 * logged by message and the list stays as it was, never reported as the
 * write's failure.
 */
async function refreshAfterWrite(what: string, refresh: () => Promise<unknown>): Promise<void> {
  try {
    await refresh();
  } catch (err) {
    console.warn(`Failed to refresh ${what} after a change:`, logMessage(err));
  }
}

export const useAdminStore = create<AdminState>((set, get) => ({
  stats: null,
  liveMetrics: null,
  signupData: [],
  messagesData: [],
  serverGrowthData: [],
  topServers: [],
  geoStats: [],
  users: [],
  usersTotal: 0,
  usersPage: 1,
  usersSearch: '',
  usersFilter: 'all',
  usersSort: 'newest',
  selectedUser: null,
  servers: [],
  serversTotal: 0,
  serversListedOnly: false,
  serversPage: 1,
  serversSearch: '',
  bans: [],
  bansTotal: 0,
  bansPage: 1,
  ipBans: [],
  ipBansTotal: 0,
  ipBansPage: 1,
  storageStats: null,
  storageFiles: [],
  storageFilesTotal: 0,
  storageFilesPage: 1,
  storageFilter: 'all',
  topUploaders: [],
  announcements: [],
  announcementsTotal: 0,
  announcementsPage: 1,
  announcementsFilter: 'all',
  reports: [],
  reportsTotal: 0,
  reportsPage: 1,
  reportsFilter: 'all',
  auditLogs: [],
  auditLogsTotal: 0,
  auditLogsPage: 1,
  auditLogsFilter: '',
  auditLogsSearch: '',
  supportTickets: [],
  supportTicketsTotal: 0,
  supportTicketsPage: 1,
  supportTicketsFilter: 'all',
  activeTicket: null,
  activeTicketMessages: [],
  infraServers: [],
  sfuStats: null,
  globalLimits: null,
  serverLimits: null,
  serverLimitsServerId: null,
  serverWebhooks: [],
  serverWebhooksServerId: null,
  serverWebhooksLoading: false,
  serverWebhooksError: false,
  featureFlags: [],
  rateLimits: [],
  jobs: null,
  jobsError: false,
  jobRuns: {},
  loading: false,

  fetchStats: async () => {
    try {
      // Long work: an unfiltered count of every message
      const { data } = await api.get('/admin/stats', { timeout: API_LONG_WORK_TIMEOUT_MS });
      set({ stats: data.data });
    } catch {
      console.error('Failed to fetch admin stats');
    }
  },

  fetchSignups: async (days = 30) => {
    try {
      const { data } = await api.get(`/admin/signups?days=${days}`);
      set({ signupData: data.data });
    } catch {
      console.error('Failed to fetch signup data');
    }
  },

  fetchMessagesPerHour: async (hours = 24) => {
    try {
      // Long work: every message of the period is counted (up to a week's
      // traffic), so its length is the installation's volume
      const { data } = await api.get(`/admin/messages-per-hour?hours=${hours}`, { timeout: API_LONG_WORK_TIMEOUT_MS });
      set({ messagesData: data.data });
    } catch {
      console.error('Failed to fetch messages data');
    }
  },

  fetchServerGrowth: async (days = 30) => {
    try {
      const { data } = await api.get(`/admin/server-growth?days=${days}`);
      set({ serverGrowthData: data.data });
    } catch {
      console.error('Failed to fetch server growth data');
    }
  },

  fetchTopServers: async (limit = 10) => {
    try {
      // Long work: every message joined to its channel and grouped by space
      const { data } = await api.get(`/admin/top-servers?limit=${limit}`, { timeout: API_LONG_WORK_TIMEOUT_MS });
      set({ topServers: data.data });
    } catch {
      console.error('Failed to fetch top servers');
    }
  },

  fetchGeoStats: async () => {
    try {
      const { data } = await api.get('/admin/stats/geo');
      set({ geoStats: data.data });
    } catch {
      console.error('Failed to fetch geo stats');
    }
  },

  fetchSfuStats: async () => {
    try {
      const { data } = await api.get('/admin/stats/sfu');
      set({ sfuStats: data.data });
    } catch {
      console.error('Failed to fetch SFU stats');
    }
  },

  fetchLiveMetrics: async () => {
    try {
      const { data } = await api.get('/admin/stats/live');
      set({ liveMetrics: data.data });
    } catch {
      console.error('Failed to fetch live metrics');
    }
  },

  subscribeMetrics: () => {
    // Clean up any existing subscription
    if (metricsReconnectUnsub) { metricsReconnectUnsub(); metricsReconnectUnsub = null; }
    if (metricsRetryTimer) { clearInterval(metricsRetryTimer); metricsRetryTimer = null; }
    const oldSocket = getSocket();
    if (oldSocket && metricsHandler) oldSocket.off('admin:metrics', metricsHandler);

    metricsHandler = (data: AdminMetricsSnapshot) => {
      set({ liveMetrics: data });
    };

    function doSubscribe(): boolean {
      const s = getSocket();
      if (!s) return false;
      s.emit('admin:subscribe_metrics');
      if (metricsHandler) {
        s.off('admin:metrics', metricsHandler);
        s.on('admin:metrics', metricsHandler);
      }
      return true;
    }

    // Try immediately; if socket isn't ready yet, retry until it is
    if (!doSubscribe()) {
      metricsRetryTimer = setInterval(() => {
        if (doSubscribe()) {
          if (metricsRetryTimer) { clearInterval(metricsRetryTimer); metricsRetryTimer = null; }
        }
      }, 500);
    }

    // Re-subscribe on reconnect
    metricsReconnectUnsub = onSocketReconnect(() => { doSubscribe(); });
  },

  unsubscribeMetrics: () => {
    if (metricsRetryTimer) { clearInterval(metricsRetryTimer); metricsRetryTimer = null; }
    const socket = getSocket();
    if (socket) {
      socket.emit('admin:unsubscribe_metrics');
      if (metricsHandler) socket.off('admin:metrics', metricsHandler);
    }
    metricsHandler = null;
    if (metricsReconnectUnsub) {
      metricsReconnectUnsub();
      metricsReconnectUnsub = null;
    }
  },

  fetchUsers: async (page?: number) => {
    const state = get();
    const p = page ?? state.usersPage;
    set({ loading: true });
    try {
      const { data } = await api.get('/admin/users', {
        params: { page: p, limit: 12, search: state.usersSearch, filter: state.usersFilter, sort: state.usersSort },
      });
      set({ users: data.data, usersTotal: data.total, usersPage: p });
    } catch (err) {
      // Fetchers must not reject unhandled — surface and log instead
      console.error('Failed to fetch users:', logMessage(err));
      toast.error('Failed to load users');
    } finally {
      set({ loading: false });
    }
  },

  setUsersSearch: (search) => set({ usersSearch: search }),
  setUsersFilter: (filter) => set({ usersFilter: filter }),
  setUsersSort: (sort) => set({ usersSort: sort }),

  fetchUserDetail: async (userId) => {
    try {
      const { data } = await api.get(`/admin/users/${userId}`);
      set({ selectedUser: data.data });
    } catch {
      toast.error('Failed to load user details');
    }
  },

  clearSelectedUser: () => set({ selectedUser: null }),

  banUser: async (userId, reason, banIps) => {
    await api.post(`/admin/users/${userId}/ban`, { reason, banIps });
    // Refresh lists
    await get().fetchUsers();
  },

  unbanUser: async (userId) => {
    await api.post(`/admin/users/${userId}/unban`);
    await get().fetchUsers();
  },

  deleteUser: async (userId) => {
    // Long work: the account's rows, files and memberships go in one deletion
    await api.delete(`/admin/users/${userId}`, { timeout: API_LONG_WORK_TIMEOUT_MS });
    await get().fetchUsers();
  },

  fetchUserOwnedServers: async (userId) => {
    const { data } = await api.get(`/admin/users/${userId}/owned-servers`);
    return data.data as OwnedServerInfo[];
  },

  deleteUserWithTransfers: async (userId, serverActions) => {
    // Long work: the account's deletion plus a transfer or delete of every owned space
    await api.delete(`/admin/users/${userId}`, { data: { serverActions }, timeout: API_LONG_WORK_TIMEOUT_MS });
    await get().fetchUsers();
  },

  updateUserRole: async (userId, role) => {
    await api.patch(`/admin/users/${userId}/role`, { role });
  },

  toggleSupporter: async (userId, isSupporter, supporterTier) => {
    await api.patch(`/admin/users/${userId}/supporter`, { isSupporter, ...(supporterTier !== undefined && { supporterTier }) });
  },

  fetchServers: async (page?: number) => {
    const state = get();
    const p = page ?? state.serversPage;
    const seq = ++serversFetchSeq;
    set({ loading: true });
    try {
      // Long work: a group-by over the listed spaces' messages
      const { data } = await api.get('/admin/servers', {
        params: { page: p, limit: 12, search: state.serversSearch, ...(state.serversListedOnly ? { listed: '1' } : {}) },
        timeout: API_LONG_WORK_TIMEOUT_MS,
      });
      // A slower earlier answer must not paint over a newer filter or search
      if (seq !== serversFetchSeq) return;
      // A refetch can land past the end ("Listed only" page 3 held one
      // server, now blocked): show the last page that still has rows.
      const lastPage = Math.max(1, Math.ceil(data.total / 12));
      if (data.data.length === 0 && p > lastPage) {
        await get().fetchServers(lastPage);
        return;
      }
      set({ servers: data.data, serversTotal: data.total, serversPage: p });
    } catch (err) {
      if (seq !== serversFetchSeq) return;
      // Fetchers must not reject unhandled — surface and log instead
      console.error('Failed to fetch servers:', logMessage(err));
      toast.error('Failed to load servers');
    } finally {
      if (seq === serversFetchSeq) set({ loading: false });
    }
  },

  setServersSearch: (search) => set({ serversSearch: search }),

  setServersListedOnly: (listedOnly) => set({ serversListedOnly: listedOnly }),

  setServerDiscovery: async (serverId, patch) => {
    const { data } = await api.patch(`/admin/servers/${serverId}/discovery`, patch);
    const next = data.data as ServerDiscoveryState;
    // The list is not live: patch the loaded row in place so the chips and
    // the action buttons follow without a round trip. (A "Listed only" view
    // refetches from the component so a blocked server drops out of it.)
    set((s) => ({ servers: s.servers.map((srv) => (srv.id === serverId ? { ...srv, ...next } : srv)) }));
    return next;
  },

  deleteServer: async (serverId) => {
    // Long work: the delete runs over every message and file the space holds
    await api.delete(`/admin/servers/${serverId}`, { timeout: API_LONG_WORK_TIMEOUT_MS });
    await get().fetchServers();
  },

  fetchBans: async (page?: number) => {
    try {
      const p = page ?? get().bansPage;
      const { data } = await api.get('/admin/bans', { params: { page: p, limit: 12 } });
      set({ bans: data.data, bansTotal: data.total, bansPage: p });
    } catch {
      toast.error('Failed to load ban list');
    }
  },

  fetchIpBans: async (page?: number) => {
    try {
      const p = page ?? get().ipBansPage;
      const { data } = await api.get('/admin/ip-bans', { params: { page: p, limit: 12 } });
      set({ ipBans: data.data, ipBansTotal: data.total, ipBansPage: p });
    } catch {
      toast.error('Failed to load IP ban list');
    }
  },

  addIpBan: async (ip, reason) => {
    await api.post('/admin/ip-bans', { ip, reason });
    await get().fetchIpBans();
  },

  removeIpBan: async (id) => {
    await api.delete(`/admin/ip-bans/${id}`);
    await get().fetchIpBans();
  },

  fetchAnnouncements: async (page?: number) => {
    const state = get();
    const p = page ?? state.announcementsPage;
    set({ loading: true });
    try {
      const { data } = await api.get('/admin/announcements', {
        params: { page: p, limit: 12, filter: state.announcementsFilter },
      });
      set({ announcements: data.data, announcementsTotal: data.total, announcementsPage: p });
    } finally {
      set({ loading: false });
    }
  },

  setAnnouncementsFilter: (filter) => set({ announcementsFilter: filter }),

  createAnnouncement: async (body) => {
    await api.post('/admin/announcements', body);
    await refreshAfterWrite('announcements', () => get().fetchAnnouncements(1));
  },

  publishAnnouncement: async (id) => {
    await api.post(`/admin/announcements/${id}/publish`);
    await refreshAfterWrite('announcements', () => get().fetchAnnouncements());
  },

  deleteAnnouncement: async (id) => {
    await api.delete(`/admin/announcements/${id}`);
    await refreshAfterWrite('announcements', () => get().fetchAnnouncements());
  },

  fetchReports: async (page?: number) => {
    const state = get();
    const p = page ?? state.reportsPage;
    set({ loading: true });
    try {
      const { data } = await api.get('/admin/reports', {
        params: { page: p, limit: 12, filter: state.reportsFilter },
      });
      set({ reports: data.data, reportsTotal: data.total, reportsPage: p });
    } finally {
      set({ loading: false });
    }
  },

  setReportsFilter: (filter) => set({ reportsFilter: filter }),

  resolveReport: async (id, body) => {
    try {
      await api.post(`/admin/reports/${id}/resolve`, body);
    } catch (err) {
      toast.error(apiErrorMessage(err, 'Failed to resolve the report'));
      console.error('Failed to resolve the report:', logMessage(err));
      return false;
    }
    // The action went through: the refetch only brings the list up to date.
    try {
      await get().fetchReports();
    } catch (err) {
      console.warn('Failed to refresh the reports:', logMessage(err));
    }
    return true;
  },

  dismissReport: async (id) => {
    try {
      await api.post(`/admin/reports/${id}/dismiss`);
    } catch (err) {
      toast.error(apiErrorMessage(err, 'Failed to dismiss the report'));
      console.error('Failed to dismiss the report:', logMessage(err));
      return false;
    }
    // The action went through: the refetch only brings the list up to date.
    try {
      await get().fetchReports();
    } catch (err) {
      console.warn('Failed to refresh the reports:', logMessage(err));
    }
    return true;
  },

  subscribeReports: () => {
    const socket = getSocket();
    if (!socket) return;
    const adminSocket = socket as unknown as AdminSocket;

    // Clean up any existing subscription to prevent listener accumulation
    if (reportsHandler) adminSocket.off('report:new', reportsHandler);
    if (reportsReconnectUnsub) { reportsReconnectUnsub(); reportsReconnectUnsub = null; }

    reportsHandler = () => {
      get().fetchReports();
      get().fetchStats();
    };

    adminSocket.emit('admin:subscribe_reports');
    adminSocket.on('report:new', reportsHandler);

    reportsReconnectUnsub = onSocketReconnect(() => {
      const s = getSocket();
      if (s && reportsHandler) {
        const as = s as unknown as AdminSocket;
        as.emit('admin:subscribe_reports');
        as.off('report:new', reportsHandler);
        as.on('report:new', reportsHandler);
      }
    });
  },

  unsubscribeReports: () => {
    const socket = getSocket();
    if (socket) {
      const adminSocket = socket as unknown as AdminSocket;
      adminSocket.emit('admin:unsubscribe_reports');
      if (reportsHandler) adminSocket.off('report:new', reportsHandler);
    }
    reportsHandler = null;
    if (reportsReconnectUnsub) {
      reportsReconnectUnsub();
      reportsReconnectUnsub = null;
    }
  },

  fetchAuditLogs: async (page?: number) => {
    const state = get();
    const p = page ?? state.auditLogsPage;
    set({ loading: true });
    try {
      const { data } = await api.get('/admin/audit-logs', {
        params: { page: p, limit: 12, action: state.auditLogsFilter || undefined, search: state.auditLogsSearch || undefined },
      });
      set({ auditLogs: data.data, auditLogsTotal: data.total, auditLogsPage: p });
    } finally {
      set({ loading: false });
    }
  },

  setAuditLogsFilter: (filter) => set({ auditLogsFilter: filter }),
  setAuditLogsSearch: (search) => set({ auditLogsSearch: search }),

  fetchSupportTickets: async (page?: number) => {
    const state = get();
    const p = page ?? state.supportTicketsPage;
    set({ loading: true });
    try {
      const { data } = await api.get('/admin/support/tickets', {
        params: { page: p, limit: 12, status: state.supportTicketsFilter === 'all' ? undefined : state.supportTicketsFilter },
      });
      set({ supportTickets: data.data, supportTicketsTotal: data.total, supportTicketsPage: p });
    } finally {
      set({ loading: false });
    }
  },

  setSupportTicketsFilter: (filter) => {
    set({ supportTicketsFilter: filter });
    get().fetchSupportTickets(1);
  },

  claimTicket: async (id) => {
    try {
      await api.post(`/admin/support/tickets/${id}/claim`);
    } catch (err) {
      toast.error(apiErrorMessage(err, 'Failed to claim the ticket'));
      console.error('Failed to claim the ticket:', logMessage(err));
      return false;
    }
    // The action went through: the refresh below only brings the view up to date.
    try {
      // Update activeTicket status immediately + refetch messages (includes system message)
      const activeTicket = get().activeTicket;
      if (activeTicket && activeTicket.id === id) {
        set({ activeTicket: { ...activeTicket, status: 'claimed' } });
        await get().fetchTicketMessages(id);
      }
      await get().fetchSupportTickets();
    } catch (err) {
      console.warn('Failed to refresh the ticket list:', logMessage(err));
    }
    return true;
  },

  fetchTicketMessages: async (id) => {
    try {
      const { data } = await api.get(`/admin/support/tickets/${id}/messages`);
      set({ activeTicketMessages: data.data });
    } catch {
      console.error('Failed to fetch ticket messages');
    }
  },

  sendTicketMessage: async (id, content) => {
    try {
      const { data } = await api.post(`/admin/support/tickets/${id}/messages`, { content });
      // Append message from REST response immediately (dedup with socket events)
      const msg = data.data as SupportMessageData;
      const msgs = get().activeTicketMessages;
      if (!msgs.some((m) => m.id === msg.id)) {
        set({ activeTicketMessages: [...msgs, msg] });
      }
      return true;
    } catch (err) {
      toast.error(apiErrorMessage(err, 'Failed to send the reply'));
      console.error('Failed to send the reply:', logMessage(err));
      return false;
    }
  },

  closeTicket: async (id) => {
    try {
      await api.post(`/admin/support/tickets/${id}/close`);
    } catch (err) {
      toast.error(apiErrorMessage(err, 'Failed to close the ticket'));
      console.error('Failed to close the ticket:', logMessage(err));
      return false;
    }
    // The action went through: the refresh below only brings the view up to date.
    try {
      // Update activeTicket status immediately + refetch messages (includes system message)
      const activeTicket = get().activeTicket;
      if (activeTicket && activeTicket.id === id) {
        set({ activeTicket: { ...activeTicket, status: 'closed' } });
        await get().fetchTicketMessages(id);
      }
      await get().fetchSupportTickets();
    } catch (err) {
      console.warn('Failed to refresh the ticket list:', logMessage(err));
    }
    return true;
  },

  setActiveTicket: (ticket) => {
    set({ activeTicket: ticket, activeTicketMessages: [] });
    if (ticket) {
      get().fetchTicketMessages(ticket.id);
    }
  },

  subscribeSupport: () => {
    const socket = getSocket();
    if (!socket) return;
    const adminSocket = socket as unknown as AdminSocket;

    // Clean up any existing subscription to prevent listener accumulation
    if (supportTicketHandler) adminSocket.off('support:ticket:new', supportTicketHandler);
    if (supportMessageHandler) adminSocket.off('support:message:new', supportMessageHandler);
    if (supportStatusHandler) adminSocket.off('support:status_change', supportStatusHandler);
    if (supportReconnectUnsub) { supportReconnectUnsub(); supportReconnectUnsub = null; }

    supportTicketHandler = () => {
      get().fetchSupportTickets();
      get().fetchStats();
    };

    supportMessageHandler = (msg: SupportMessageData) => {
      const activeTicket = get().activeTicket;
      if (activeTicket && msg.ticketId === activeTicket.id) {
        const msgs = get().activeTicketMessages;
        if (!msgs.some((m) => m.id === msg.id)) {
          set({ activeTicketMessages: [...msgs, msg] });
        }
      }
    };

    supportStatusHandler = (data) => {
      const activeTicket = get().activeTicket;
      if (activeTicket && data.ticketId === activeTicket.id) {
        set({ activeTicket: { ...activeTicket, status: data.status as SupportTicket['status'], claimedById: data.claimedById ?? null, claimedByUsername: data.claimedByUsername ?? null } });
      }
      // Refresh list
      get().fetchSupportTickets();
    };

    adminSocket.emit('admin:subscribe_support');
    adminSocket.on('support:ticket:new', supportTicketHandler);
    adminSocket.on('support:message:new', supportMessageHandler);
    adminSocket.on('support:status_change', supportStatusHandler);

    supportReconnectUnsub = onSocketReconnect(() => {
      const s = getSocket();
      if (s) {
        const as = s as unknown as AdminSocket;
        as.emit('admin:subscribe_support');
        if (supportTicketHandler) {
          as.off('support:ticket:new', supportTicketHandler);
          as.on('support:ticket:new', supportTicketHandler);
        }
        if (supportMessageHandler) {
          as.off('support:message:new', supportMessageHandler);
          as.on('support:message:new', supportMessageHandler);
        }
        if (supportStatusHandler) {
          as.off('support:status_change', supportStatusHandler);
          as.on('support:status_change', supportStatusHandler);
        }
      }
    });
  },

  unsubscribeSupport: () => {
    const socket = getSocket();
    if (socket) {
      const adminSocket = socket as unknown as AdminSocket;
      adminSocket.emit('admin:unsubscribe_support');
      if (supportTicketHandler) adminSocket.off('support:ticket:new', supportTicketHandler);
      if (supportMessageHandler) adminSocket.off('support:message:new', supportMessageHandler);
      if (supportStatusHandler) adminSocket.off('support:status_change', supportStatusHandler);
    }
    supportTicketHandler = null;
    supportMessageHandler = null;
    supportStatusHandler = null;
    if (supportReconnectUnsub) {
      supportReconnectUnsub();
      supportReconnectUnsub = null;
    }
  },

  fetchJobs: async () => {
    const seq = ++jobsSeq;
    try {
      const { data } = await api.get('/admin/jobs');
      if (seq !== jobsSeq) return;
      set({ jobs: data.data as AdminJob[], jobsError: false });
    } catch (err) {
      if (seq !== jobsSeq) return;
      set({ jobsError: true });
      console.error('Failed to fetch jobs:', logMessage(err));
    }
  },

  fetchJobRuns: async (name, more = false) => {
    const held = get().jobRuns[name];
    const before = more ? held?.nextCursor ?? null : null;
    if (more && before === null) return;
    const seq = (jobRunsFetchSeq.get(name) ?? 0) + 1;
    jobRunsFetchSeq.set(name, seq);
    const write = (next: Partial<JobRunsState>) => set((state) => ({
      jobRuns: {
        ...state.jobRuns,
        [name]: { ...(state.jobRuns[name] ?? EMPTY_JOB_RUNS), ...next },
      },
    }));
    write({ loading: true, error: false });
    try {
      const { data } = await api.get(`/admin/jobs/${encodeURIComponent(name)}/runs`, { params: before ? { before } : {} });
      if (jobRunsFetchSeq.get(name) !== seq) return;
      const page = data.data as AdminJobRunsPage;
      const runs = more ? [...(get().jobRuns[name]?.runs ?? []), ...page.runs] : page.runs;
      write({ runs, nextCursor: page.nextCursor, loading: false });
    } catch (err) {
      if (jobRunsFetchSeq.get(name) !== seq) return;
      write({ loading: false, error: true });
      console.error('Failed to fetch the runs of a job:', logMessage(err));
    }
  },

  setJobMode: async (name, mode) => {
    let job: AdminJob;
    try {
      const { data } = await api.put(`/admin/jobs/${encodeURIComponent(name)}`, { mode });
      job = data.data as AdminJob;
    } catch (err) {
      toast.error(apiErrorMessage(err, 'Failed to switch the job'));
      console.error('Failed to switch the job:', logMessage(err));
      return false;
    }
    // The answer is the job as the list shows it, and newer than any list asked for before it
    jobsSeq += 1;
    set((state) => ({ jobs: state.jobs ? state.jobs.map((j) => (j.name === job.name ? job : j)) : state.jobs }));
    return true;
  },

  fetchFeatureFlags: async () => {
    try {
      const { data } = await api.get('/admin/feature-flags');
      set({ featureFlags: data.data });
    } catch {
      console.error('Failed to fetch feature flags');
    }
  },

  updateFeatureFlag: async (name, enabled) => {
    await api.put(`/admin/feature-flags/${name}`, { enabled });
    await get().fetchFeatureFlags();
  },

  resetFeatureFlag: async (name) => {
    await api.post(`/admin/feature-flags/${name}/reset`);
    await get().fetchFeatureFlags();
  },

  fetchRateLimits: async () => {
    try {
      const { data } = await api.get('/admin/rate-limits');
      set({ rateLimits: data.data });
    } catch {
      console.error('Failed to fetch rate limits');
    }
  },

  updateRateLimit: async (name, updates) => {
    await api.put(`/admin/rate-limits/${name}`, updates);
    await get().fetchRateLimits();
  },

  resetRateLimit: async (name) => {
    await api.post(`/admin/rate-limits/${name}/reset`);
    await get().fetchRateLimits();
  },

  clearUserRateLimits: async (key) => {
    const { data } = await api.post('/admin/rate-limits/clear-user', { key });
    return data.data.cleared as number;
  },

  fetchGlobalLimits: async () => {
    try {
      const { data } = await api.get('/admin/limits/global');
      set({ globalLimits: data.data });
    } catch {
      console.error('Failed to fetch global limits');
    }
  },

  updateGlobalLimits: async (limits) => {
    await api.put('/admin/limits/global', limits);
    await get().fetchGlobalLimits();
    toast.success('Global limits updated');
  },

  fetchServerLimits: async (serverId) => {
    try {
      const { data } = await api.get(`/admin/limits/servers/${serverId}`);
      set({ serverLimits: data.data, serverLimitsServerId: serverId });
    } catch {
      console.error('Failed to fetch server limits');
    }
  },

  updateServerLimits: async (serverId, limits) => {
    await api.put(`/admin/limits/servers/${serverId}`, limits);
    await get().fetchServerLimits(serverId);
    toast.success('Server limits updated');
  },

  resetServerLimits: async (serverId) => {
    await api.delete(`/admin/limits/servers/${serverId}`);
    set({ serverLimits: { maxChannelsPerServer: null, maxVoiceUsersPerChannel: null, maxCategoriesPerServer: null, maxMembersPerServer: null, maxWebhooksPerServer: null, maxSecureChannelsPerServer: null } });
    toast.success('Server limits reset to global defaults');
  },

  fetchServerWebhooks: async (serverId) => {
    const seq = ++serverWebhooksFetchSeq;
    set((s) => ({
      // Another server's rows never show under this one's title; a refetch of
      // the same server keeps its rows on screen until the answer lands
      serverWebhooks: s.serverWebhooksServerId === serverId ? s.serverWebhooks : [],
      serverWebhooksServerId: serverId,
      serverWebhooksLoading: true,
      serverWebhooksError: false,
    }));
    try {
      const { data } = await api.get(`/admin/servers/${serverId}/webhooks`);
      if (seq !== serverWebhooksFetchSeq) return;
      set({ serverWebhooks: data.data as AdminWebhook[] });
    } catch (err) {
      if (seq !== serverWebhooksFetchSeq) return;
      console.error('Failed to fetch server webhooks:', logMessage(err));
      set({ serverWebhooksError: true });
      toast.error(apiErrorMessage(err, 'Failed to load webhooks'));
    } finally {
      if (seq === serverWebhooksFetchSeq) set({ serverWebhooksLoading: false });
    }
  },

  setServerWebhookEnabled: async (webhookId, enabled) => {
    try {
      await api.patch(`/admin/webhooks/${webhookId}`, { enabled });
      toast.success(enabled ? 'Webhook enabled' : 'Webhook disabled');
    } catch (err) {
      console.error('Failed to update webhook:', logMessage(err));
      // e.g. "Webhook not found" when its owner deleted it meanwhile
      toast.error(apiErrorMessage(err, 'Failed to update the webhook'));
    }
    const serverId = get().serverWebhooksServerId;
    if (serverId) await get().fetchServerWebhooks(serverId);
  },

  deleteServerWebhook: async (webhookId, purge) => {
    try {
      // Long work: a purge deletes the webhook's whole history in batches first
      const { data } = await api.delete(`/admin/webhooks/${webhookId}${purge ? '?purge=1' : ''}`, { timeout: API_LONG_WORK_TIMEOUT_MS });
      const deleted = Number(data?.data?.deletedMessages ?? 0);
      toast.success(purge ? `Webhook deleted with ${deleted} message${deleted === 1 ? '' : 's'}` : 'Webhook deleted');
    } catch (err) {
      console.error('Failed to delete webhook:', logMessage(err));
      toast.error(apiErrorMessage(err, 'Failed to delete the webhook'));
    }
    const serverId = get().serverWebhooksServerId;
    if (serverId) await get().fetchServerWebhooks(serverId);
  },

  fetchStorageStats: async () => {
    try {
      // Long work: lists the whole bucket and reads every key the database holds
      const { data } = await api.get('/admin/storage/stats', { timeout: API_LONG_WORK_TIMEOUT_MS });
      set({ storageStats: data.data });
    } catch {
      console.error('Failed to fetch storage stats');
    }
  },

  fetchTopUploaders: async () => {
    try {
      // Long work: lists the whole bucket and reads every attachment row
      const { data } = await api.get('/admin/storage/top-uploaders', { timeout: API_LONG_WORK_TIMEOUT_MS });
      set({ topUploaders: data.data });
    } catch {
      console.error('Failed to fetch top uploaders');
    }
  },

  fetchStorageFiles: async (page?: number) => {
    const state = get();
    const p = page ?? state.storageFilesPage;
    set({ loading: true });
    try {
      // Long work: lists the whole bucket and reads every reference row
      const { data } = await api.get('/admin/storage/files', {
        params: { page: p, limit: 12, filter: state.storageFilter },
        timeout: API_LONG_WORK_TIMEOUT_MS,
      });
      set({ storageFiles: data.data, storageFilesTotal: data.total, storageFilesPage: p });
    } finally {
      set({ loading: false });
    }
  },

  setStorageFilter: (filter) => set({ storageFilter: filter }),

  deleteStorageFile: async (key) => {
    await api.delete(`/admin/storage/files/${key}`);
    await refreshAfterWrite('storage', () => Promise.all([get().fetchStorageStats(), get().fetchStorageFiles()]));
  },

  cleanupOrphans: async () => {
    // Long work: a sweep over the whole bucket, deleting in batches
    const { data } = await api.post<{ data: OrphanCleanupResult }>('/admin/storage/cleanup-orphans', undefined, { timeout: API_LONG_WORK_TIMEOUT_MS });
    await refreshAfterWrite('storage', () => Promise.all([get().fetchStorageStats(), get().fetchStorageFiles()]));
    return data.data;
  },

  fetchInfraServers: async () => {
    try {
      const { data } = await api.get('/admin/infra-servers');
      set({ infraServers: data.data });
    } catch (err) {
      console.error('[Admin] Failed to fetch infrastructure servers:', logMessage(err));
    }
  },

  createInfraServer: async (serverData) => {
    await api.post('/admin/infra-servers', serverData);
    await get().fetchInfraServers();
  },

  updateInfraServer: async (id, serverData) => {
    await api.patch(`/admin/infra-servers/${id}`, serverData);
    await get().fetchInfraServers();
  },

  deleteInfraServer: async (id) => {
    await api.delete(`/admin/infra-servers/${id}`);
    set((s) => ({ infraServers: s.infraServers.filter((srv) => srv.id !== id) }));
  },

  exportUsers: async () => {
    // Long work: a whole-table export, paged on the server
    const { data } = await api.get('/admin/export/users', { timeout: API_LONG_WORK_TIMEOUT_MS });
    return data.data;
  },

  exportServers: async () => {
    // Long work: a whole-table export, paged on the server
    const { data } = await api.get('/admin/export/servers', { timeout: API_LONG_WORK_TIMEOUT_MS });
    return data.data;
  },

  exportBans: async () => {
    // Long work: a whole-table export, paged on the server
    const { data } = await api.get('/admin/export/bans', { timeout: API_LONG_WORK_TIMEOUT_MS });
    return data.data;
  },

  exportIpBans: async () => {
    // Long work: a whole-table export, paged on the server
    const { data } = await api.get('/admin/export/ip-bans', { timeout: API_LONG_WORK_TIMEOUT_MS });
    return data.data;
  },
}));
