import { useEffect, useState, useCallback, useRef } from 'react';
import { Search, Trash2, Settings2, RotateCcw, Save, X, Star, StarOff, Ban, ShieldOff, Webhook } from 'lucide-react';
import { useAdminStore } from '../stores/adminStore';
import { AdminTable } from './AdminTable';
import { AdminConfirmModal } from './AdminConfirmModal';
import { DirectoryChips } from './DirectoryChips';
import { AdminServerWebhooksModal } from './AdminServerWebhooksModal';
import { toast } from '../stores/toastStore';
import { apiErrorMessage, logMessage, failureMessage } from '../utils/apiError';
import { LIMITS } from '@voxium/shared';
import type { AdminServer, ResourceLimits, ServerResourceLimits } from '@voxium/shared';

const LIMIT_FIELDS: Array<{ key: keyof ResourceLimits; label: string; description: string; min: number; max: number }> = [
  { key: 'maxChannelsPerServer', label: 'Max Channels / Server', description: 'Maximum text + voice channels per server (secure channels are counted separately)', min: 1, max: 500 },
  { key: 'maxVoiceUsersPerChannel', label: 'Max Voice Users / Channel', description: 'Maximum users in a single voice channel', min: 1, max: LIMITS.MAX_VOICE_USERS_PER_CHANNEL_ADMIN_MAX },
  { key: 'maxCategoriesPerServer', label: 'Max Categories / Server', description: 'Maximum channel categories per server', min: 1, max: 200 },
  { key: 'maxMembersPerServer', label: 'Max Members / Server', description: 'Maximum members per server (0 = unlimited)', min: 0, max: 100000 },
  { key: 'maxWebhooksPerServer', label: 'Max Webhooks / Server', description: 'Maximum incoming webhooks per server (0 freezes creation)', min: 0, max: 100 },
  { key: 'maxSecureChannelsPerServer', label: 'Max Secure Channels / Server', description: 'Maximum secure (end-to-end encrypted, invite-only) channels per server, apart from the channel limit (0 freezes creation)', min: 0, max: 100 },
];

type LimitKey = keyof ResourceLimits;

const TESTED_VOICE_USERS = LIMITS.VOICE_USERS_PER_CHANNEL_LOAD_TESTED;

/**
 * The warning shown under a limit field, or null. Voice channels have only
 * been load-tested up to TESTED_VOICE_USERS users; a value above it (typed, or
 * stored before the maximum was lowered) is allowed up to the maximum but
 * untested.
 */
function limitWarning(key: LimitKey, text: string): string | null {
  if (key !== 'maxVoiceUsersPerChannel') return null;
  const value = parseLimit(text);
  if (value === null || value <= TESTED_VOICE_USERS) return null;
  const stored = value > LIMITS.MAX_VOICE_USERS_PER_CHANNEL_ADMIN_MAX
    ? ` Values above ${LIMITS.MAX_VOICE_USERS_PER_CHANNEL_ADMIN_MAX} can no longer be saved; this one stays as stored until it is changed.`
    : '';
  return `Above ${TESTED_VOICE_USERS} users, the most this has been load-tested with. Larger channels are untested and may degrade.${stored}`;
}

/** Refusal text for a typed value over the field's maximum, else null. */
function overMaximum(field: { label: string; max: number }, value: number, stored: number | null | undefined): string | null {
  // An old stored value above the maximum is left alone, not rewritten
  if (value <= field.max || value === stored) return null;
  return `${field.label} must be at most ${field.max}`;
}

const WHOLE_NUMBER_RE = /^[0-9]+$/;
const NOT_A_WHOLE_NUMBER = 'Every limit needs a whole number';

/** The typed text as a limit, or null when it is not a whole number (empty included). */
function parseLimit(text: string): number | null {
  const trimmed = text.trim();
  if (!WHOLE_NUMBER_RE.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * The draft of one limits form. Each field keeps the TEXT the admin typed: a
 * cleared field is '' (never coerced to 0, which freezes webhook creation and
 * makes members unlimited out of a slip of the backspace key).
 *
 * Text a number input cannot parse (Firefox lets letters in) reads as '', and
 * typing it into an already empty field fires no change at all, so the draft
 * alone cannot tell "cleared" from "unreadable". The element's own
 * `validity.badInput` can, and Save asks it.
 */
function useLimitsDraft(initial: () => Record<LimitKey, string>) {
  const [draft, setDraft] = useState<Record<LimitKey, string>>(initial);
  const inputs = useRef<Partial<Record<LimitKey, HTMLInputElement | null>>>({});

  const bindInput = (key: LimitKey) => ({
    ref: (el: HTMLInputElement | null) => { inputs.current[key] = el; },
    value: draft[key],
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
      const { value } = e.target;
      setDraft((d) => ({ ...d, [key]: value }));
    },
  });

  const isUnreadable = (key: LimitKey) => inputs.current[key]?.validity?.badInput === true;

  return { draft, setDraft, bindInput, isUnreadable };
}

function limitsToText(limits: ResourceLimits): Record<LimitKey, string> {
  const text = {} as Record<LimitKey, string>;
  for (const f of LIMIT_FIELDS) text[f.key] = String(limits[f.key]);
  return text;
}

// Directory curation (server discovery). Featured is a hand-picked row on the
// first page of Explore and never changes the ranked list; Block hides the
// server and the owner cannot relist until an admin unblocks (hiding alone
// invites a relist war). Unblock does not relist: the owner switches it back
// on. Every action is audited server-side.
type CurationAction = 'feature' | 'unfeature' | 'block' | 'unblock';
const CURATION: Record<CurationAction, {
  title: string; confirmLabel: string; variant: 'danger' | 'primary';
  patch: { featured?: boolean; blocked?: boolean }; done: string; message: (server: AdminServer) => string;
}> = {
  feature: {
    title: 'Feature in Explore', confirmLabel: 'Feature', variant: 'primary', patch: { featured: true }, done: 'Server featured',
    message: (s) => `Show "${s.name}" in the Featured row on the first page of Explore? Featured is hand-picked and never changes the ranked list.`,
  },
  unfeature: {
    title: 'Remove from Featured', confirmLabel: 'Unfeature', variant: 'primary', patch: { featured: false }, done: 'Server unfeatured',
    // Only this action clears the stamp: a hidden featured server would come
    // back to the Featured row the moment its owner relists it.
    message: (s) => s.discoveryListed
      ? `Take "${s.name}" out of the Featured row? It stays listed.`
      : `Take "${s.name}" out of the Featured row? It is hidden right now; without this it returns to the Featured row the moment it is listed again.`,
  },
  block: {
    title: 'Block from directory', confirmLabel: 'Block', variant: 'danger', patch: { blocked: true }, done: 'Server blocked from the directory',
    message: (s) => `Hide "${s.name}" from Explore and stop its owner from relisting it until an admin unblocks it? Members, invites and the server itself are not affected.`
      + (s.featuredAt ? ' It also loses its Featured spot, which Unblock does not restore.' : ''),
  },
  unblock: {
    title: 'Unblock from directory', confirmLabel: 'Unblock', variant: 'primary', patch: { blocked: false }, done: 'Server unblocked. Its owner can relist it from Server settings.',
    message: (s) => `Lift the directory block on "${s.name}"? It does not relist by itself: the owner switches it back on from Server settings, Discovery tab.`,
  },
};

export function AdminServerList() {
  const {
    servers, serversTotal, serversPage, serversSearch, serversListedOnly, loading,
    fetchServers, setServersSearch, setServersListedOnly, setServerDiscovery, deleteServer,
    globalLimits, serverLimits, serverLimitsServerId,
    fetchGlobalLimits, updateGlobalLimits,
    fetchServerLimits, updateServerLimits, resetServerLimits,
  } = useAdminStore();
  const [searchInput, setSearchInput] = useState(serversSearch);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [editingServer, setEditingServer] = useState<{ id: string; name: string } | null>(null);
  const [showGlobalLimits, setShowGlobalLimits] = useState(false);
  const [curation, setCuration] = useState<{ server: AdminServer; action: CurationAction } | null>(null);
  const [webhooksServer, setWebhooksServer] = useState<{ id: string; name: string } | null>(null);

  useEffect(() => {
    fetchServers(1);
    fetchGlobalLimits();
  }, [fetchServers, fetchGlobalLimits]);

  const handleSearch = useCallback(() => {
    setServersSearch(searchInput);
    fetchServers(1);
  }, [searchInput, setServersSearch, fetchServers]);

  const openServerLimits = (server: { id: string; name: string }) => {
    setEditingServer(server);
    fetchServerLimits(server.id);
  };

  const columns = [
    { key: 'name', label: 'Name' },
    { key: 'owner', label: 'Owner' },
    { key: 'directory', label: 'Directory', width: '180px' },
    { key: 'members', label: 'Members', width: '80px' },
    { key: 'channels', label: 'Channels', width: '80px' },
    { key: 'messages', label: 'Messages', width: '100px' },
    { key: 'created', label: 'Created', width: '120px' },
    { key: 'actions', label: '', width: '180px' },
  ];

  const rows = servers.map((server) => ({
    name: <span className="text-vox-text-primary font-medium">{server.name}</span>,
    owner: server.ownerUsername,
    directory: <DirectoryChips server={server} />,
    members: server.memberCount,
    channels: server.channelCount,
    messages: server.messageCount.toLocaleString(),
    created: new Date(server.createdAt).toLocaleDateString(),
    actions: (
      <div className="flex gap-1" onClick={(e) => e.stopPropagation()}>
        {server.featuredAt ? (
          <button
            onClick={() => setCuration({ server, action: 'unfeature' })}
            className="p-1 rounded text-purple-400 hover:text-vox-text-primary"
            title="Remove from Featured"
            data-testid="server-unfeature"
          >
            <StarOff size={14} />
          </button>
        ) : (
          <button
            onClick={() => setCuration({ server, action: 'feature' })}
            disabled={!server.discoveryListed}
            className="p-1 rounded text-vox-text-muted hover:text-purple-400 disabled:opacity-30 disabled:cursor-not-allowed"
            title={server.discoveryListed ? 'Feature in Explore' : 'Only listed servers can be featured'}
            data-testid="server-feature"
          >
            <Star size={14} />
          </button>
        )}
        {server.discoveryBlockedAt ? (
          <button
            onClick={() => setCuration({ server, action: 'unblock' })}
            className="p-1 rounded text-orange-400 hover:text-vox-text-primary"
            title="Unblock from directory"
            data-testid="server-unblock"
          >
            <ShieldOff size={14} />
          </button>
        ) : (
          <button
            onClick={() => setCuration({ server, action: 'block' })}
            className="p-1 rounded text-vox-text-muted hover:text-orange-400"
            title="Block from directory"
            data-testid="server-block"
          >
            <Ban size={14} />
          </button>
        )}
        <button
          onClick={() => openServerLimits({ id: server.id, name: server.name })}
          className="p-1 rounded text-vox-text-muted hover:text-vox-accent-info"
          title="Configure limits"
        >
          <Settings2 size={14} />
        </button>
        <button
          onClick={() => setWebhooksServer({ id: server.id, name: server.name })}
          className="p-1 rounded text-vox-text-muted hover:text-vox-accent-info"
          title="Webhooks"
          data-testid="server-webhooks"
        >
          <Webhook size={14} />
        </button>
        <button
          onClick={() => setDeleteTarget({ id: server.id, name: server.name })}
          className="p-1 rounded text-vox-text-muted hover:text-vox-accent-danger"
          title="Delete server"
        >
          <Trash2 size={14} />
        </button>
      </div>
    ),
  }));

  return (
    <div className="space-y-4">
      <h2 className="text-xl font-bold text-vox-text-primary">Servers</h2>

      {/* Global Limits Panel */}
      <div className="rounded-lg bg-vox-bg-secondary border border-vox-border">
        <button
          onClick={() => setShowGlobalLimits(!showGlobalLimits)}
          className="w-full flex items-center justify-between px-4 py-3 text-sm font-semibold text-vox-text-primary hover:bg-vox-bg-hover rounded-lg transition-colors"
        >
          <span className="flex items-center gap-2">
            <Settings2 size={14} className="text-vox-accent-info" />
            Global Resource Limits
          </span>
          <span className="text-xs text-vox-text-muted">{showGlobalLimits ? 'Hide' : 'Show'}</span>
        </button>
        {showGlobalLimits && globalLimits && (
          <div className="px-4 pb-4 border-t border-vox-border">
            <p className="text-xs text-vox-text-muted mt-3 mb-3">
              Default limits applied to all servers. Per-server overrides take priority.
            </p>
            <GlobalLimitsEditor limits={globalLimits} onSave={updateGlobalLimits} />
          </div>
        )}
      </div>

      {/* Search + Table */}
      <div className="flex gap-2">
        <div className="relative flex-1">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-vox-text-muted" />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
            placeholder="Search servers..."
            className="w-full rounded-md bg-vox-bg-hover border border-vox-border text-sm text-vox-text-primary pl-9 pr-3 py-2 placeholder:text-vox-text-muted focus:outline-none focus:border-vox-accent-primary"
          />
        </div>
        <label className="flex items-center gap-2 px-3 text-xs text-vox-text-secondary whitespace-nowrap select-none" title="Only servers currently in Explore">
          <input
            type="checkbox"
            checked={serversListedOnly}
            onChange={(e) => { setServersListedOnly(e.target.checked); fetchServers(1); }}
            className="rounded"
            data-testid="servers-listed-only"
          />
          Listed only
        </label>
        <button onClick={handleSearch} className="px-4 py-2 text-sm rounded-md bg-vox-accent-primary text-white hover:bg-vox-accent-hover transition-colors">
          Search
        </button>
      </div>

      <div className="rounded-lg bg-vox-bg-secondary border border-vox-border overflow-hidden">
        <AdminTable columns={columns} rows={rows} page={serversPage} total={serversTotal} onPageChange={(p) => fetchServers(p)} />
      </div>

      {loading && (
        <div className="flex justify-center py-4">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-vox-accent-primary border-t-transparent" />
        </div>
      )}

      {/* Server Limits Modal */}
      {editingServer && (
        <ServerLimitsModal
          serverName={editingServer.name}
          serverId={editingServer.id}
          serverLimits={serverLimitsServerId === editingServer.id ? serverLimits : null}
          globalLimits={globalLimits}
          onSave={(limits) => updateServerLimits(editingServer.id, limits)}
          onReset={() => resetServerLimits(editingServer.id)}
          onClose={() => setEditingServer(null)}
        />
      )}

      {webhooksServer && (
        <AdminServerWebhooksModal
          serverId={webhooksServer.id}
          serverName={webhooksServer.name}
          onClose={() => setWebhooksServer(null)}
        />
      )}

      {curation && (
        <AdminConfirmModal
          title={CURATION[curation.action].title}
          message={CURATION[curation.action].message(curation.server)}
          confirmLabel={CURATION[curation.action].confirmLabel}
          variant={CURATION[curation.action].variant}
          onConfirm={async () => {
            const spec = CURATION[curation.action];
            try {
              await setServerDiscovery(curation.server.id, spec.patch);
              toast.success(spec.done);
              // "Listed only": a blocked server no longer belongs on the page
              if (serversListedOnly) await fetchServers();
            } catch (err) {
              // the server says why (e.g. "Only listed servers can be featured")
              toast.error(apiErrorMessage(err, 'Failed to update the directory state'));
            }
            setCuration(null);
          }}
          onCancel={() => setCuration(null)}
        />
      )}

      {deleteTarget && (
        <AdminConfirmModal
          title="Delete Server"
          message={`Permanently delete "${deleteTarget.name}"? All channels, messages, and members will be removed. This cannot be undone.`}
          confirmLabel="Delete Server"
          onConfirm={async () => {
            try {
              await deleteServer(deleteTarget.id);
              toast.success('Server deleted');
            } catch (err) { toast.error(failureMessage(err, 'Failed to delete server')); }
            setDeleteTarget(null);
          }}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </div>
  );
}

function LimitWarning({ text }: { text: string | null }) {
  if (!text) return null;
  return <p role="status" className="text-[10px] text-vox-accent-warning mt-0.5">{text}</p>;
}

// ─── Global Limits Editor ──────────────────────────────────────────────────

function GlobalLimitsEditor({ limits, onSave }: { limits: ResourceLimits; onSave: (l: Partial<ResourceLimits>) => Promise<void> }) {
  const { draft, setDraft, bindInput, isUnreadable } = useLimitsDraft(() => limitsToText(limits));
  const [saving, setSaving] = useState(false);

  useEffect(() => { setDraft(limitsToText(limits)); }, [limits, setDraft]);

  // A cleared field parses to null, so it counts as a change: Save shows up
  // and says why it refuses instead of the form silently looking untouched
  const hasChanges = LIMIT_FIELDS.some((f) => parseLimit(draft[f.key]) !== limits[f.key]);

  const handleSave = async () => {
    const values: Partial<ResourceLimits> = {};
    for (const f of LIMIT_FIELDS) {
      const value = isUnreadable(f.key) ? null : parseLimit(draft[f.key]);
      // Every global limit is required: there is no lower layer to fall back to
      if (value === null) {
        toast.error(NOT_A_WHOLE_NUMBER);
        return;
      }
      const tooBig = overMaximum(f, value, limits[f.key]);
      if (tooBig) {
        toast.error(tooBig);
        return;
      }
      // A stored value above the maximum is not sent back (the server would
      // clamp it): it stays as stored
      if (value > f.max) continue;
      values[f.key] = value;
    }
    setSaving(true);
    try {
      await onSave(values);
    } catch (err) {
      console.error('Failed to save global limits:', logMessage(err));
      toast.error(apiErrorMessage(err, 'Failed to save limits'));
    }
    setSaving(false);
  };

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {LIMIT_FIELDS.map((field) => (
          <div key={field.key}>
            <label className="block text-xs font-medium text-vox-text-secondary mb-1">{field.label}</label>
            <input
              type="number"
              min={field.min}
              max={field.max}
              step={1}
              {...bindInput(field.key)}
              className="w-full rounded-md bg-vox-bg-hover border border-vox-border text-sm text-vox-text-primary px-3 py-1.5 focus:outline-none focus:border-vox-accent-primary"
            />
            <p className="text-[10px] text-vox-text-muted mt-0.5">{field.description}</p>
            <LimitWarning text={limitWarning(field.key, draft[field.key])} />
          </div>
        ))}
      </div>
      {hasChanges && (
        <div className="flex justify-end gap-2 pt-1">
          <button onClick={() => setDraft(limitsToText(limits))} className="px-3 py-1.5 text-xs rounded-md text-vox-text-muted hover:text-vox-text-primary hover:bg-vox-bg-hover transition-colors">
            Cancel
          </button>
          <button
            onClick={handleSave}
            disabled={saving}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md bg-vox-accent-primary text-white hover:bg-vox-accent-hover disabled:opacity-50 transition-colors"
          >
            <Save size={12} />
            Save Global Limits
          </button>
        </div>
      )}
    </div>
  );
}

// ─── Server Limits Modal ───────────────────────────────────────────────────

function emptyOverrides(): Record<LimitKey, string> {
  const text = {} as Record<LimitKey, string>;
  for (const f of LIMIT_FIELDS) text[f.key] = '';
  return text;
}

function ServerLimitsModal({
  serverName,
  serverId: _serverId,
  serverLimits,
  globalLimits,
  onSave,
  onReset,
  onClose,
}: {
  serverName: string;
  serverId: string;
  serverLimits: ServerResourceLimits | null;
  globalLimits: ResourceLimits | null;
  onSave: (limits: Partial<ServerResourceLimits>) => Promise<void>;
  onReset: () => Promise<void>;
  onClose: () => void;
}) {
  const { draft, setDraft, bindInput, isUnreadable } = useLimitsDraft(emptyOverrides);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (serverLimits) {
      const d = emptyOverrides();
      for (const f of LIMIT_FIELDS) {
        const v = serverLimits[f.key];
        d[f.key] = v !== null && v !== undefined ? String(v) : '';
      }
      setDraft(d);
    }
  }, [serverLimits, setDraft]);

  const handleSave = async () => {
    const updates: Partial<ServerResourceLimits> = {};
    for (const f of LIMIT_FIELDS) {
      const text = draft[f.key].trim();
      // '' is "use the global default" here, unless the input holds text it could not parse
      if (text === '' && !isUnreadable(f.key)) {
        updates[f.key] = null;
        continue;
      }
      const value = parseLimit(text);
      if (value === null) {
        toast.error(NOT_A_WHOLE_NUMBER);
        return;
      }
      const tooBig = overMaximum(f, value, serverLimits?.[f.key]);
      if (tooBig) {
        toast.error(tooBig);
        return;
      }
      // A stored override above the maximum is not sent back: it stays as stored
      if (value > f.max) continue;
      updates[f.key] = value;
    }
    setSaving(true);
    try {
      await onSave(updates);
    } catch (err) {
      console.error('Failed to save server limits:', logMessage(err));
      toast.error(apiErrorMessage(err, 'Failed to save server limits'));
    }
    setSaving(false);
  };

  const handleReset = async () => {
    setSaving(true);
    try {
      await onReset();
      setDraft(emptyOverrides());
    } catch (err) {
      console.error('Failed to reset server limits:', logMessage(err));
      toast.error(apiErrorMessage(err, 'Failed to reset limits'));
    }
    setSaving(false);
  };

  const hasOverrides = LIMIT_FIELDS.some((f) => draft[f.key] !== '');

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
      <div className="bg-vox-bg-secondary border border-vox-border rounded-lg w-full max-w-lg mx-4 shadow-xl">
        <div className="flex items-center justify-between px-5 py-4 border-b border-vox-border">
          <div>
            <h3 className="text-sm font-semibold text-vox-text-primary">Server Limits</h3>
            <p className="text-xs text-vox-text-muted">{serverName}</p>
          </div>
          <button onClick={onClose} className="p-1 rounded hover:bg-vox-bg-hover text-vox-text-muted hover:text-vox-text-primary">
            <X size={16} />
          </button>
        </div>

        <div className="px-5 py-4 space-y-3">
          <p className="text-xs text-vox-text-muted">
            Leave empty to use the global default. Set a value to override for this server only.
          </p>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {LIMIT_FIELDS.map((field) => {
              const globalVal = globalLimits?.[field.key] ?? '-';
              return (
                <div key={field.key}>
                  <label className="block text-xs font-medium text-vox-text-secondary mb-1">
                    {field.label}
                    <span className="ml-2 text-[10px] text-vox-text-muted font-normal">Global: {globalVal}</span>
                  </label>
                  <input
                    type="number"
                    min={field.min}
                    max={field.max}
                    step={1}
                    {...bindInput(field.key)}
                    placeholder={String(globalVal)}
                    className="w-full rounded-md bg-vox-bg-hover border border-vox-border text-sm text-vox-text-primary px-3 py-1.5 placeholder:text-vox-text-muted/50 focus:outline-none focus:border-vox-accent-primary"
                  />
                  <LimitWarning text={limitWarning(field.key, draft[field.key])} />
                </div>
              );
            })}
          </div>
        </div>

        <div className="flex items-center justify-between px-5 py-3 border-t border-vox-border">
          <button
            onClick={handleReset}
            disabled={saving || !hasOverrides}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md text-vox-text-muted hover:text-vox-accent-warning hover:bg-vox-bg-hover disabled:opacity-30 transition-colors"
            title="Remove all overrides and use global defaults"
          >
            <RotateCcw size={12} />
            Reset to Global
          </button>
          <div className="flex gap-2">
            <button onClick={onClose} className="px-3 py-1.5 text-xs rounded-md text-vox-text-muted hover:text-vox-text-primary hover:bg-vox-bg-hover transition-colors">
              Cancel
            </button>
            <button
              onClick={handleSave}
              disabled={saving}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md bg-vox-accent-primary text-white hover:bg-vox-accent-hover disabled:opacity-50 transition-colors"
            >
              <Save size={12} />
              Save
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
