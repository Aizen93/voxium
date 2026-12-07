import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Ban, ShieldOff, Trash2, Globe, ShieldCheck, ShieldMinus, Heart, Sparkles, Crown, Server as ServerIcon } from 'lucide-react';
import { useAuthStore } from '../stores/authStore';
import { useAdminStore } from '../stores/adminStore';
import type { OwnedServerInfo } from '../stores/adminStore';
import { AdminConfirmModal } from './AdminConfirmModal';
import { AdminDeleteUserModal } from './AdminDeleteUserModal';
import { DirectoryChips } from './DirectoryChips';
import { toast } from '../stores/toastStore';
import { logMessage, failureMessage } from '../utils/apiError';

interface Props {
  userId: string;
  onBack: () => void;
}

export function AdminUserDetail({ userId, onBack }: Props) {
  const { selectedUser, fetchUserDetail, fetchUserOwnedServers, banUser, unbanUser, deleteUser, updateUserRole, toggleSupporter } = useAdminStore();
  const currentUser = useAuthStore((s) => s.user);
  const isSuperAdmin = currentUser?.role === 'superadmin';
  // What the server allows (routes/admin.ts): an admin may ban or delete
  // members only; a superadmin anyone who is not a superadmin
  const canModerateTarget = selectedUser
    ? (isSuperAdmin ? selectedUser.role !== 'superadmin' : selectedUser.role === 'user')
    : false;
  const [confirmAction, setConfirmAction] = useState<'ban' | 'unban' | 'delete' | 'deleteWithTransfer' | 'promote' | 'demote' | null>(null);
  const [banReason, setBanReason] = useState('');
  const [banIps, setBanIps] = useState(false);
  const [banning, setBanning] = useState(false);
  const banningRef = useRef(false);

  useEffect(() => {
    fetchUserDetail(userId);
  }, [userId, fetchUserDetail]);

  // The servers this user owns, with what each one shows in Explore. Loaded
  // beside the detail (a separate endpoint the delete-user flow shares).
  const [ownedServers, setOwnedServers] = useState<OwnedServerInfo[] | null>(null);
  // A platform ban / unban from this page changes every owned server's
  // listing (the owner's ban is one of its inputs): reload the panel too.
  const [ownedReload, setOwnedReload] = useState(0);
  const reloadOwnedServers = () => setOwnedReload((n) => n + 1);
  useEffect(() => {
    let cancelled = false;
    setOwnedServers(null);
    fetchUserOwnedServers(userId)
      .then((list) => { if (!cancelled) setOwnedServers(list); })
      .catch((err) => {
        console.error('Failed to load owned servers:', logMessage(err));
        if (!cancelled) { setOwnedServers([]); toast.error('Failed to load owned servers'); }
      });
    return () => { cancelled = true; };
  }, [userId, fetchUserOwnedServers, ownedReload]);

  if (!selectedUser) {
    return (
      <div className="flex justify-center py-12">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-vox-accent-primary border-t-transparent" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <button onClick={onBack} className="flex items-center gap-2 text-sm text-vox-text-muted hover:text-vox-text-primary">
        <ArrowLeft size={16} /> Back to Users
      </button>

      {/* User Info */}
      <div className="rounded-lg bg-vox-bg-secondary border border-vox-border p-6">
        <div className="flex items-start justify-between">
          <div>
            <h2 className="text-xl font-bold text-vox-text-primary">{selectedUser.displayName}</h2>
            <p className="text-sm text-vox-text-muted">@{selectedUser.username}</p>
            <p className="text-sm text-vox-text-secondary mt-1">{selectedUser.email}</p>
          </div>
          <div className="flex items-center gap-2">
            <span className={`text-xs px-2 py-1 rounded ${
              selectedUser.role === 'superadmin' ? 'bg-yellow-500/20 text-yellow-400' :
              selectedUser.role === 'admin' ? 'bg-vox-accent-primary/20 text-vox-accent-primary' :
              'bg-vox-bg-hover text-vox-text-muted'
            }`}>
              {selectedUser.role}
            </span>
            {selectedUser.isSupporter && (
              <span className={`text-xs px-2 py-1 rounded flex items-center gap-1 ${
                selectedUser.supporterTier === 'first' ? 'bg-amber-500/20 text-amber-400' :
                selectedUser.supporterTier === 'top' ? 'bg-purple-500/20 text-purple-400' :
                'bg-pink-500/20 text-pink-400'
              }`}>
                {selectedUser.supporterTier === 'first' ? <Sparkles size={10} /> :
                 selectedUser.supporterTier === 'top' ? <Crown size={10} /> :
                 <Heart size={10} />}
                {selectedUser.supporterTier === 'first' ? 'First Supporter' :
                 selectedUser.supporterTier === 'top' ? 'Top Supporter' :
                 'Supporter'}
              </span>
            )}
            {selectedUser.bannedAt && (
              <span className="text-xs px-2 py-1 rounded bg-vox-accent-danger/20 text-vox-accent-danger">BANNED</span>
            )}
          </div>
        </div>

        <div className="mt-4 grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4 text-sm">
          <div>
            <p className="text-vox-text-muted">Status</p>
            <p className="text-vox-text-primary">{selectedUser.status}</p>
          </div>
          <div>
            <p className="text-vox-text-muted">Registered</p>
            {/* Time-of-day matters here: bot waves register on a fixed cadence,
                and the pattern is invisible at date granularity */}
            <p className="text-vox-text-primary">{new Date(selectedUser.createdAt).toLocaleString()}</p>
          </div>
          <div>
            <p className="text-vox-text-muted">Email verification</p>
            {selectedUser.emailVerified ? (
              <p className="text-vox-voice-connected" data-testid="user-verified-status">
                Verified
                {selectedUser.emailVerifiedAt && (
                  <span className="block text-xs text-vox-text-muted">{new Date(selectedUser.emailVerifiedAt).toLocaleString()}</span>
                )}
              </p>
            ) : (
              <p className="text-vox-accent-warning" data-testid="user-verified-status">Not verified</p>
            )}
          </div>
          {selectedUser._count && (
            <>
              <div>
                <p className="text-vox-text-muted">Messages</p>
                <p className="text-vox-text-primary">{selectedUser._count.messages?.toLocaleString()}</p>
              </div>
              <div>
                <p className="text-vox-text-muted">Servers</p>
                <p className="text-vox-text-primary">{selectedUser._count.memberships}</p>
              </div>
              <div>
                <p className="text-vox-text-muted">Owned Servers</p>
                <p className="text-vox-text-primary">{selectedUser._count.ownedServers ?? 0}</p>
              </div>
            </>
          )}
        </div>

        {selectedUser.bannedAt && (
          <div className="mt-4 p-3 rounded bg-vox-accent-danger/10 border border-vox-accent-danger/30">
            <p className="text-xs text-vox-accent-danger font-medium">Banned on {new Date(selectedUser.bannedAt).toLocaleString()}</p>
            {selectedUser.banReason && <p className="text-xs text-vox-text-secondary mt-1">Reason: {selectedUser.banReason}</p>}
          </div>
        )}

        {/* Actions */}
        {selectedUser.role !== 'superadmin' && (
          <div className="mt-6 flex flex-wrap gap-3">
            {/* The server lets an admin ban or delete members only, and a
                superadmin anyone but another superadmin: the buttons used to
                show regardless and fail with a generic error */}
            {canModerateTarget && (selectedUser.bannedAt ? (
              <button
                onClick={() => setConfirmAction('unban')}
                className="flex items-center gap-2 px-4 py-2 text-sm rounded-md bg-vox-accent-success/20 text-vox-accent-success hover:bg-vox-accent-success/30"
              >
                <ShieldOff size={14} /> Unban
              </button>
            ) : (
              <button
                onClick={() => setConfirmAction('ban')}
                className="flex items-center gap-2 px-4 py-2 text-sm rounded-md bg-vox-accent-warning/20 text-vox-accent-warning hover:bg-vox-accent-warning/30"
              >
                <Ban size={14} /> Ban User
              </button>
            ))}
            {canModerateTarget && (
              <button
                onClick={() => setConfirmAction(
                  (selectedUser._count?.ownedServers ?? 0) > 0 ? 'deleteWithTransfer' : 'delete'
                )}
                className="flex items-center gap-2 px-4 py-2 text-sm rounded-md bg-vox-accent-danger/20 text-vox-accent-danger hover:bg-vox-accent-danger/30"
              >
                <Trash2 size={14} /> Delete User
              </button>
            )}
            {!canModerateTarget && (
              // Inside this block the target is never a superadmin (the whole
              // action row is hidden for them above): the only refusal left
              // is an admin looking at another admin
              <span className="text-xs text-vox-text-muted self-center">
                Only a superadmin can ban or delete an admin.
              </span>
            )}

            {isSuperAdmin && (
              selectedUser.role === 'admin' ? (
                <button
                  onClick={() => setConfirmAction('demote')}
                  className="flex items-center gap-2 px-4 py-2 text-sm rounded-md bg-orange-500/20 text-orange-400 hover:bg-orange-500/30"
                >
                  <ShieldMinus size={14} /> Demote to User
                </button>
              ) : (
                <button
                  onClick={() => setConfirmAction('promote')}
                  className="flex items-center gap-2 px-4 py-2 text-sm rounded-md bg-vox-accent-primary/20 text-vox-accent-primary hover:bg-vox-accent-primary/30"
                >
                  <ShieldCheck size={14} /> Promote to Admin
                </button>
              )
            )}

            <button
              onClick={async () => {
                try {
                  await toggleSupporter(selectedUser.id, !selectedUser.isSupporter);
                  await fetchUserDetail(selectedUser.id);
                  toast.success(selectedUser.isSupporter ? 'Supporter badge removed' : 'Supporter badge granted');
                } catch (err) {
                  toast.error(failureMessage(err, 'Failed to update supporter status'));
                }
              }}
              className={`flex items-center gap-2 px-4 py-2 text-sm rounded-md ${
                selectedUser.isSupporter
                  ? 'bg-pink-500/20 text-pink-400 hover:bg-pink-500/30'
                  : 'bg-vox-bg-tertiary text-vox-text-secondary hover:bg-vox-bg-hover'
              }`}
            >
              <Heart size={14} /> {selectedUser.isSupporter ? 'Remove Supporter' : 'Grant Supporter'}
            </button>

            {selectedUser.isSupporter && (
              <div className="flex items-center gap-2">
                <span className="text-xs text-vox-text-muted">Tier:</span>
                {([
                  { value: null, label: 'Regular', icon: Heart, active: 'bg-pink-500/20 text-pink-400 ring-1 ring-pink-500/50' },
                  { value: 'first', label: 'First', icon: Sparkles, active: 'bg-amber-500/20 text-amber-400 ring-1 ring-amber-500/50' },
                  { value: 'top', label: 'Top', icon: Crown, active: 'bg-purple-500/20 text-purple-400 ring-1 ring-purple-500/50' },
                ] as const).map(({ value, label, icon: Icon, active }) => (
                  <button
                    key={label}
                    onClick={async () => {
                      try {
                        await toggleSupporter(selectedUser.id, true, value);
                        await fetchUserDetail(selectedUser.id);
                        toast.success(`Supporter tier set to ${label}`);
                      } catch (err) {
                        toast.error(failureMessage(err, 'Failed to update supporter tier'));
                      }
                    }}
                    className={`flex items-center gap-1 px-2 py-1 text-xs rounded-md transition-colors ${
                      (selectedUser.supporterTier ?? null) === value
                        ? active
                        : 'bg-vox-bg-tertiary text-vox-text-muted hover:bg-vox-bg-hover'
                    }`}
                    title={`Set tier to ${label}`}
                  >
                    <Icon size={12} /> {label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* IP History */}
      {selectedUser.ipRecords && selectedUser.ipRecords.length > 0 && (
        <div className="rounded-lg bg-vox-bg-secondary border border-vox-border p-4">
          <h3 className="text-sm font-semibold text-vox-text-primary mb-3 flex items-center gap-2">
            <Globe size={14} /> IP History
          </h3>
          <div className="space-y-2">
            {selectedUser.ipRecords.map((record, i) => (
              <div key={i} className="flex items-center justify-between gap-2 text-sm py-1">
                <span className="flex items-center gap-2 min-w-0">
                  <code className="text-vox-text-primary font-mono text-xs bg-vox-bg-hover px-2 py-0.5 rounded">{record.ip}</code>
                  {/* The registration IP is the forensic anchor for bot triage */}
                  {record.kind === 'register' && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-vox-accent-primary/20 text-vox-accent-primary shrink-0">registration</span>
                  )}
                  {record.country && <span className="text-vox-text-muted text-xs truncate">{record.country}</span>}
                </span>
                <span className="text-vox-text-muted text-xs shrink-0">{new Date(record.lastSeenAt).toLocaleString()}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Owned servers: the directory profile and state of each */}
      {ownedServers && ownedServers.length > 0 && (
        <div className="rounded-lg bg-vox-bg-secondary border border-vox-border p-4" data-testid="owned-servers-panel">
          <h3 className="text-sm font-semibold text-vox-text-primary mb-3 flex items-center gap-2">
            <ServerIcon size={14} /> Owned Servers
          </h3>
          <div className="space-y-3">
            {ownedServers.map((server) => (
              <div key={server.id} className="flex flex-col gap-1 border-b border-vox-border/50 pb-3 last:border-0 last:pb-0" data-testid="owned-server-row">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium text-vox-text-primary truncate">{server.name}</span>
                  <span className="text-xs text-vox-text-muted shrink-0">
                    {server.memberCount} {server.memberCount === 1 ? 'member' : 'members'}
                  </span>
                </div>
                <DirectoryChips server={server} />
                <p className="text-xs text-vox-text-secondary whitespace-pre-wrap" data-testid="owned-server-description">
                  {server.description ?? <span className="italic text-vox-text-muted">No description</span>}
                </p>
                {server.tags.length > 0 && (
                  <div className="flex flex-wrap gap-1" data-testid="owned-server-tags">
                    {server.tags.map((tag) => (
                      <span key={tag} className="px-1.5 py-0.5 rounded bg-vox-bg-hover text-[10px] text-vox-text-secondary">{tag}</span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Ban Modal */}
      {confirmAction === 'ban' && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="w-full max-w-md rounded-lg bg-vox-bg-secondary p-6 shadow-xl border border-vox-border">
            <h3 className="text-lg font-semibold text-vox-text-primary mb-4">Ban {selectedUser.username}</h3>
            <div className="space-y-3">
              <input
                type="text"
                value={banReason}
                onChange={(e) => setBanReason(e.target.value)}
                placeholder="Ban reason (optional)"
                className="w-full rounded-md bg-vox-bg-hover border border-vox-border text-sm text-vox-text-primary px-3 py-2 placeholder:text-vox-text-muted focus:outline-none focus:border-vox-accent-primary"
              />
              <label className="flex items-center gap-2 text-sm text-vox-text-secondary">
                <input type="checkbox" checked={banIps} onChange={(e) => setBanIps(e.target.checked)} className="rounded" />
                Also ban all known IP addresses
              </label>
            </div>
            <div className="flex justify-end gap-3 mt-6">
              <button onClick={() => setConfirmAction(null)} className="px-4 py-2 text-sm rounded-md bg-vox-bg-hover text-vox-text-secondary">Cancel</button>
              <button
                aria-disabled={banning}
                onClick={async () => {
                  // One request at a time: a ban can wait minutes, a second click must not send a second one
                  if (banningRef.current) return;
                  banningRef.current = true;
                  setBanning(true);
                  try {
                    await banUser(selectedUser!.id, banReason || undefined, banIps);
                    toast.success('User banned');
                    setBanReason('');
                    setBanIps(false);
                    setConfirmAction(null);
                    fetchUserDetail(userId);
                    reloadOwnedServers();
                  } catch (err) { toast.error(failureMessage(err, 'Failed to ban user')); }
                  finally {
                    banningRef.current = false;
                    setBanning(false);
                  }
                }}
                className={`px-4 py-2 text-sm rounded-md bg-vox-accent-danger text-white hover:bg-red-600 ${banning ? 'opacity-60 cursor-wait' : ''}`}
              >
                Ban
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Unban / Delete Confirm */}
      {confirmAction === 'unban' && (
        <AdminConfirmModal
          title="Unban User"
          message={`Remove ban from "${selectedUser.username}"?`}
          confirmLabel="Unban"
          danger={false}
          onConfirm={async () => {
            try {
              await unbanUser(selectedUser!.id);
              toast.success('User unbanned');
              fetchUserDetail(userId);
              reloadOwnedServers();
            } catch (err) { toast.error(failureMessage(err, 'Failed to unban user')); }
            setConfirmAction(null);
          }}
          onCancel={() => setConfirmAction(null)}
        />
      )}

      {confirmAction === 'delete' && (
        <AdminConfirmModal
          title="Delete User"
          message={`Permanently delete "${selectedUser.username}"? This action cannot be undone.`}
          confirmLabel="Delete"
          dismissible={false}
          requireTypedText={selectedUser.username ?? ''}
          onConfirm={async () => {
            try {
              await deleteUser(selectedUser!.id);
              toast.success('User deleted');
              onBack();
            } catch (err) { toast.error(failureMessage(err, 'Failed to delete user')); }
            setConfirmAction(null);
          }}
          onCancel={() => setConfirmAction(null)}
        />
      )}

      {confirmAction === 'deleteWithTransfer' && (
        <AdminDeleteUserModal
          userId={selectedUser.id}
          username={selectedUser.username}
          onSuccess={() => {
            setConfirmAction(null);
            onBack();
          }}
          onCancel={() => setConfirmAction(null)}
        />
      )}

      {confirmAction === 'promote' && (
        <AdminConfirmModal
          title="Promote to Admin"
          message={`Promote "${selectedUser.username}" to admin? They will get access to the admin dashboard; changing roles, managing infrastructure servers and banning or deleting other admins stay superadmin-only.`}
          confirmLabel="Promote"
          danger={false}
          onConfirm={async () => {
            try {
              await updateUserRole(selectedUser!.id, 'admin');
              toast.success(`${selectedUser!.username} promoted to admin`);
              fetchUserDetail(userId);
            } catch (err) { toast.error(failureMessage(err, 'Failed to promote user')); }
            setConfirmAction(null);
          }}
          onCancel={() => setConfirmAction(null)}
        />
      )}

      {confirmAction === 'demote' && (
        <AdminConfirmModal
          title="Demote to User"
          message={`Demote "${selectedUser.username}" to regular user? They will lose access to the admin dashboard.`}
          confirmLabel="Demote"
          onConfirm={async () => {
            try {
              await updateUserRole(selectedUser!.id, 'user');
              toast.success(`${selectedUser!.username} demoted to user`);
              fetchUserDetail(userId);
            } catch (err) { toast.error(failureMessage(err, 'Failed to demote user')); }
            setConfirmAction(null);
          }}
          onCancel={() => setConfirmAction(null)}
        />
      )}
    </div>
  );
}
