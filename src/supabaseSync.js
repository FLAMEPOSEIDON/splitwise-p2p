/**
 * supabaseSync.js — Optional Free Supabase Cloud Bridge for Splitwise P2P (Node.js Backend).
 *
 * Uses Node's built-in `node:https` / `node:http` (zero external dependencies).
 * Mirrors the exact incremental HLC pull-then-push protocol of SupabaseSyncService.java.
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { compareHLC } = require('./hlc');
const expenses = require('./expenses');
const {
  getConfigFingerprint,
  isDirectConversationParticipant,
  encryptMessageForCloud,
  decryptMessageFromCloud,
  encryptExpenseForCloud,
  decryptExpenseFromCloud,
} = require('./messageCrypto');

const CONFIG_PATH = path.join(__dirname, '..', 'data', 'supabase_config.json');

const CP_PUSH = '__supabase_push__';
const CP_PULL = '__supabase_pull__';
const CP_GROUP_PUSH = '__supabase_group_push__';
const CP_MSG_PUSH = '__supabase_msg_push__';
const CP_MSG_PULL = '__supabase_msg_pull__';
const DM_BUCKET_ID = '__dms__';
const ZERO_HLC = '000000000000000-0000-0000';

class SupabaseSyncManager {
  constructor({ deviceId, deviceName, hlcClock, onDataMerged, onStatusChanged, onLog } = {}) {
    this.deviceId = deviceId || 'node_local';
    this.deviceName = (deviceName && String(deviceName).trim()) || 'Node Peer';
    this.hlcClock = hlcClock;
    this.onDataMerged = onDataMerged || (() => {});
    this.onStatusChanged = onStatusChanged || (() => {});
    this.log = onLog || (() => {});

    this.config = this._loadConfig();
    this.syncing = false;
    this.pendingSync = false;
    this.pollTimer = null;

    if (this.isEnabled()) {
      this._startPolling();
      this.scheduleSync();
    }
  }

  setDeviceName(name) {
    if (name && String(name).trim()) {
      this.deviceName = String(name).trim();
    }
  }

  _loadConfig() {
    if (fs.existsSync(CONFIG_PATH)) {
      try {
        return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      } catch {}
    }
    return {
      enabled: false,
      url: '',
      anonKey: '',
      connected: false,
      lastSyncTime: null,
      lastError: null,
    };
  }

  _saveConfig() {
    const dir = path.dirname(CONFIG_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(this.config, null, 2));
  }

  _normalizeUrl(raw) {
    let u = (raw || '').replace(/\s+/g, '');
    while (u.endsWith('/')) u = u.slice(0, -1);
    if (u.endsWith('/rest/v1')) u = u.slice(0, -'/rest/v1'.length);
    return u;
  }

  isEnabled() {
    return Boolean(this.config.enabled && this.config.url && this.config.anonKey);
  }

  getStatus() {
    return {
      enabled: Boolean(this.config.enabled),
      mode: this.config.enabled ? 'dual' : 'local',
      provider: 'supabase',
      url: this.config.url || '',
      anonKey: this.config.anonKey || '',
      configured: Boolean(this.config.url && this.config.anonKey),
      connected: Boolean(this.config.connected && this.config.enabled),
      syncing: this.syncing,
      lastSyncTime: this.config.lastSyncTime || null,
      lastError: this.config.lastError || null,
      keyFingerprint: getConfigFingerprint(this.config.url, this.config.anonKey),
      configuredViaQr: Boolean(this.config.configuredViaQr),
    };
  }

  async saveConfig({ enabled, url, anonKey }) {
    if (!enabled) {
      this.config.enabled = false;
      this.config.connected = false;
      this.config.lastError = null;
      this._saveConfig();
      this._stopPolling();
      this.onStatusChanged();
      return { success: true, message: 'Cloud sync disabled. Running in 100% Local Mode.' };
    }

    const cleanUrl = this._normalizeUrl(url);
    const cleanKey = (anonKey || '').replace(/\s+/g, '');
    if (!cleanUrl || !cleanUrl.startsWith('https://') || !cleanKey) {
      return { success: false, error: 'Valid HTTPS Supabase Project URL (https://...) and Anon Key are required.' };
    }

    this.config.enabled = true;
    this.config.url = cleanUrl;
    this.config.anonKey = cleanKey;
    this.config.lastError = null;

    try {
      await this._httpRequest('GET', `${cleanUrl}/rest/v1/groups?select=id&limit=1`);
      this.config.connected = true;
      this.config.lastError = null;
      this._saveConfig();
      this._startPolling();
      this.onStatusChanged();
      this.scheduleSync();
      return { success: true, connected: true, message: 'Connected to Supabase Cloud Sync!' };
    } catch (err) {
      this.config.connected = false;
      this.config.lastError = err.message;
      this._saveConfig();
      this.onStatusChanged();
      return { success: false, connected: false, error: err.message };
    }
  }

  _startPolling() {
    this._stopPolling();
    if (!this.isEnabled()) return;
    this.pollTimer = setInterval(() => {
      if (this.isEnabled() && !this.syncing) {
        this.sync().catch(() => {});
      }
    }, 15000);
  }

  _stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  scheduleSync() {
    if (!this.isEnabled()) return;
    if (this.syncing) {
      this.pendingSync = true;
      return;
    }
    setImmediate(() => {
      this.sync().catch(() => {});
    });
  }

  async sync() {
    if (!this.isEnabled()) return { success: false, synced: 0, error: 'Supabase Cloud Sync is not enabled' };
    if (this.syncing) {
      this.pendingSync = true;
      return { success: true, synced: 0 };
    }

    this.syncing = true;
    let totalMerged = 0;

    try {
      const baseUrl = this.config.url;
      await this.purgeCloudExpiredMessages();
      const localGroups = expenses.listGroups();
      const groupIds = localGroups.map((g) => g.id);

      // PHASE 1: PULL REMOTE -> LOCAL FIRST
      if (groupIds.length > 0) {
        const inClause = `(${groupIds.join(',')})`;

        // 1a. Groups
        const remoteGroups = await this._httpRequest('GET', `${baseUrl}/rest/v1/groups?id=in.${encodeURIComponent(inClause)}&select=*`);
        for (const rg of remoteGroups) {
          const oldG = expenses.getGroup(rg.id);
          const localUpdatedHlc = (oldG && oldG.updated_hlc) ? String(oldG.updated_hlc).trim() : '';
          const remoteUpdatedHlc = rg.updated_hlc ? String(rg.updated_hlc).trim() : '';
          if (remoteUpdatedHlc && this.hlcClock) this.hlcClock.update(remoteUpdatedHlc);
          expenses.updateGroupInfo(rg.id, rg.name, rg.created_by, rg.created_at, remoteUpdatedHlc);
          if (rg.group_type !== undefined || rg.icon !== undefined || rg.trip_start !== undefined || rg.trip_end !== undefined) {
            if (expenses.upsertGroupMetaFromRemote(
              rg.id,
              rg.group_type || 'other',
              rg.icon || '',
              rg.trip_start || '',
              rg.trip_end || '',
              remoteUpdatedHlc,
              localUpdatedHlc
            )) {
              totalMerged++;
            }
          }
          if (!oldG || (oldG.name !== rg.name && remoteUpdatedHlc && compareHLC(remoteUpdatedHlc, localUpdatedHlc) > 0)) {
            totalMerged++;
          }
        }

        // 1b. Pull member_removals (optional table, graceful fallback with 60s retry)
        const removedSetByGroup = new Map();
        const tryRemovalsPull = this.cloudSupportsMemberRemovals !== false || Date.now() >= (this.cloudMemberRemovalsRetryAfterMs || 0);
        if (tryRemovalsPull) {
          try {
            const remRows = await this._httpRequest('GET', `${baseUrl}/rest/v1/member_removals?group_id=in.${encodeURIComponent(inClause)}&select=*`);
            this.cloudSupportsMemberRemovals = true;
            this.cloudMemberRemovalsRetryAfterMs = 0;
            if (Array.isArray(remRows)) {
              for (const rem of remRows) {
                if (expenses.applyRemoteMemberRemoval(rem.group_id, rem.member_id, rem.device_id, rem.name, rem.removed_by, rem.removed_at, this.deviceId)) {
                  totalMerged++;
                }
                if (rem.group_id && rem.device_id) {
                  if (!removedSetByGroup.has(rem.group_id)) removedSetByGroup.set(rem.group_id, new Set());
                  removedSetByGroup.get(rem.group_id).add(rem.device_id);
                }
              }
            }
          } catch (remErr) {
            const rMsg = String((remErr && remErr.message) || '');
            if (rMsg.includes('PGRST205') || rMsg.includes('does not exist') || rMsg.includes('404') || rMsg.includes('missing')) {
              this.cloudSupportsMemberRemovals = false;
              this.cloudMemberRemovalsRetryAfterMs = Date.now() + 60000;
            }
          }
        }

        // 1c. Members
        const remoteMembers = await this._httpRequest('GET', `${baseUrl}/rest/v1/members?group_id=in.${encodeURIComponent(inClause)}&select=*`);
        for (const rm of remoteMembers) {
          if (!expenses.getGroup(rm.group_id)) continue;
          const remSet = removedSetByGroup.get(rm.group_id);
          if (remSet && remSet.has(rm.device_id)) continue;
          expenses.upsertMember(rm.id, rm.group_id, rm.name, rm.device_id, rm.joined_at);
        }

        // Prune any groups this device left or was removed from during phase 1b
        const activeGroupIds = groupIds.filter((gid) => Boolean(expenses.getGroup(gid)));
        groupIds.length = 0;
        groupIds.push(...activeGroupIds);

        // 1c & 1d. Expenses & Messages per group
        for (const gid of groupIds) {
          let maxPullHlc = expenses.getSyncCheckpoint(gid, CP_PULL);
          let moreExp = true;
          while (moreExp) {
            const expRows = await this._httpRequest(
              'GET',
              `${baseUrl}/rest/v1/expenses?group_id=eq.${encodeURIComponent(gid)}&updated_hlc=gt.${encodeURIComponent(maxPullHlc)}&order=updated_hlc.asc&limit=500&select=*`
            );
            if (!Array.isArray(expRows) || expRows.length === 0) break;

            const decExpRows = expRows.map((row) => {
              const u = row.updated_hlc || row.hlc || '';
              if (compareHLC(u, maxPullHlc) > 0) maxPullHlc = u;
              return decryptExpenseFromCloud(row, gid, baseUrl, this.config.anonKey);
            });
            totalMerged += expenses.mergeExpensesBatch(gid, decExpRows, this.hlcClock);
            expenses.updateSyncCheckpoint(gid, CP_PULL, maxPullHlc);
            if (expRows.length < 500) moreExp = false;
          }

          let maxMsgHlc = expenses.getSyncCheckpoint(gid, CP_MSG_PULL);
          let moreMsg = true;
          while (moreMsg) {
            const msgRows = await this._httpRequest(
              'GET',
              `${baseUrl}/rest/v1/messages?group_id=eq.${encodeURIComponent(gid)}&hlc=gt.${encodeURIComponent(maxMsgHlc)}&order=hlc.asc&limit=500&select=*`
            );
            if (!Array.isArray(msgRows) || msgRows.length === 0) break;

            const decMsgRows = msgRows.map((m) => {
              if (compareHLC(m.hlc || '', maxMsgHlc) > 0) maxMsgHlc = m.hlc;
              return decryptMessageFromCloud(m, gid, baseUrl, this.config.anonKey);
            });
            totalMerged += expenses.mergeMessagesBatch(gid, decMsgRows, this.hlcClock);
            expenses.updateSyncCheckpoint(gid, CP_MSG_PULL, maxMsgHlc);
            if (msgRows.length < 500) moreMsg = false;
          }
        }
      }

      // 1e. Direct Messages
      let maxDmHlc = expenses.getSyncCheckpoint(DM_BUCKET_ID, CP_MSG_PULL);
      let moreDms = true;
      while (moreDms) {
        const orFilter = `(group_id.like.dm_${this.deviceId}_*,group_id.like.dm_*_${this.deviceId})`;
        const dmRows = await this._httpRequest(
          'GET',
          `${baseUrl}/rest/v1/messages?or=${encodeURIComponent(orFilter)}&hlc=gt.${encodeURIComponent(maxDmHlc)}&order=hlc.asc&limit=500&select=*`
        );
        if (!Array.isArray(dmRows) || dmRows.length === 0) break;

        const grouped = {};
        for (const m of dmRows) {
          if (compareHLC(m.hlc || '', maxDmHlc) > 0) maxDmHlc = m.hlc;
          if (m.group_id && isDirectConversationParticipant(m.group_id, this.deviceId)) {
            if (!grouped[m.group_id]) grouped[m.group_id] = [];
            grouped[m.group_id].push(decryptMessageFromCloud(m, m.group_id, baseUrl, this.config.anonKey));
          }
        }
        for (const [cid, list] of Object.entries(grouped)) {
          totalMerged += expenses.mergeMessagesBatch(cid, list, this.hlcClock);
        }
        expenses.updateSyncCheckpoint(DM_BUCKET_ID, CP_MSG_PULL, maxDmHlc);
        if (dmRows.length < 500) moreDms = false;
      }

      // 1f. Discover cloud group invites where my device_id was added by another peer
      try {
        totalMerged += await this._discoverCloudGroupInvites(new Set(groupIds));
      } catch (_) {}

      // PHASE 2: PUSH LOCAL DELTAS -> SUPABASE
      for (const gid of groupIds) {
        try {
        const pushHlc = expenses.getSyncCheckpoint(gid, CP_PUSH);
        const groupPushHlc = expenses.getSyncCheckpoint(gid, CP_GROUP_PUSH);
        const gInfo = expenses.getGroup(gid);
        if (gInfo && (groupPushHlc === ZERO_HLC || (gInfo.updated_hlc && compareHLC(gInfo.updated_hlc, groupPushHlc) > 0))) {
          const baseRow = {
            id: gInfo.id,
            name: gInfo.name,
            created_by: gInfo.created_by,
            created_at: gInfo.created_at,
            updated_hlc: gInfo.updated_hlc || '',
          };
          const tryGroupMeta = this.cloudSupportsGroupMeta !== false || Date.now() >= (this.cloudGroupMetaRetryAfterMs || 0);
          const fullRow = tryGroupMeta
            ? {
                ...baseRow,
                group_type: gInfo.group_type || 'other',
                icon: gInfo.icon || '',
                trip_start: gInfo.trip_start || '',
                trip_end: gInfo.trip_end || '',
              }
            : baseRow;
          try {
            await this._httpRequest('POST', `${baseUrl}/rest/v1/groups?on_conflict=id`, [fullRow], { Prefer: 'resolution=merge-duplicates,return=minimal' });
            if (tryGroupMeta) {
              this.cloudSupportsGroupMeta = true;
              this.cloudGroupMetaRetryAfterMs = 0;
            }
          } catch (metaErr) {
            const msg = String((metaErr && metaErr.message) || '');
            if (tryGroupMeta && (msg.includes('PGRST204') || msg.includes('column') || msg.includes('HTTP 400'))) {
              this.cloudSupportsGroupMeta = false;
              this.cloudGroupMetaRetryAfterMs = Date.now() + 60000;
              await this._httpRequest('POST', `${baseUrl}/rest/v1/groups?on_conflict=id`, [baseRow], { Prefer: 'resolution=merge-duplicates,return=minimal' });
            } else {
              throw metaErr;
            }
          }
          expenses.updateSyncCheckpoint(gid, CP_GROUP_PUSH, gInfo.updated_hlc || this.hlcClock.tick());
        }

        const localMembers = expenses.listMembers(gid);
        const selfMembers = localMembers.filter((m) => m.device_id === this.deviceId);
        const otherMembers = localMembers.filter((m) => m.device_id !== this.deviceId);
        if (otherMembers.length > 0) {
          // Omit on_conflict so Postgres ON CONFLICT DO NOTHING skips both PK(id) and UNIQUE(group_id, device_id) races
          await this._httpRequest('POST', `${baseUrl}/rest/v1/members`, otherMembers, { Prefer: 'resolution=ignore-duplicates,return=minimal' });
        }
        if (selfMembers.length > 0) {
          await this._httpRequest('POST', `${baseUrl}/rest/v1/members?on_conflict=group_id,device_id`, selfMembers, { Prefer: 'resolution=merge-duplicates,return=minimal' });
        }

        const localExps = expenses.listExpenses(gid, { includeDeleted: true });
        const toPushExp = [];
        let maxPushedHlc = pushHlc;
        for (const exp of localExps) {
          const u = exp.updated_hlc || exp.hlc || '';
          if (pushHlc === ZERO_HLC || compareHLC(u, pushHlc) > 0) {
            toPushExp.push(encryptExpenseForCloud({
              id: exp.id,
              group_id: gid,
              description: exp.description,
              amount: exp.amount,
              paid_by: typeof exp.paid_by === 'string' ? exp.paid_by : JSON.stringify(exp.paid_by),
              split_between: typeof exp.split_between === 'string' ? exp.split_between : JSON.stringify(exp.split_between || []),
              category: exp.category || 'General',
              date: exp.date || '',
              created_by_device: exp.created_by_device || this.deviceId,
              hlc: exp.hlc || u,
              deleted: exp.deleted ? 1 : 0,
              updated_hlc: u,
            }, gid, baseUrl, this.config.anonKey));
            if (compareHLC(u, maxPushedHlc) > 0) maxPushedHlc = u;
          }
        }
        if (toPushExp.length > 0) {
          await this._pushInBatches(`${baseUrl}/rest/v1/expenses?on_conflict=id`, toPushExp, 'resolution=merge-duplicates,return=minimal');
          expenses.updateSyncCheckpoint(gid, CP_PUSH, maxPushedHlc);
        }

        const msgPushHlc = expenses.getSyncCheckpoint(gid, CP_MSG_PUSH);
        const localMsgs = expenses.listMessages(gid);
        const toPushMsgs = [];
        let maxPushedMsgHlc = msgPushHlc;
        for (const m of localMsgs) {
          if (msgPushHlc === ZERO_HLC || compareHLC(m.hlc || '', msgPushHlc) > 0) {
            toPushMsgs.push(encryptMessageForCloud(m, gid, baseUrl, this.config.anonKey));
            if (compareHLC(m.hlc || '', maxPushedMsgHlc) > 0) maxPushedMsgHlc = m.hlc;
          }
        }
        if (toPushMsgs.length > 0) {
          await this._pushInBatches(`${baseUrl}/rest/v1/messages?on_conflict=id`, toPushMsgs, 'resolution=ignore-duplicates,return=minimal');
          expenses.updateSyncCheckpoint(gid, CP_MSG_PUSH, maxPushedMsgHlc);
        }
        } catch (grpPushErr) {
          this.log(`Supabase group push skipped (${gid}): ${grpPushErr.message}`);
        }
      }

      // 2e. Push Direct Messages
      const dmPushHlc = expenses.getSyncCheckpoint(DM_BUCKET_ID, CP_MSG_PUSH);
      const dmIds = expenses.listDmConversationIds();
      const toPushDms = [];
      let maxPushedDmHlc = dmPushHlc;
      for (const dmId of dmIds) {
        if (!isDirectConversationParticipant(dmId, this.deviceId)) continue;
        const dmMsgs = expenses.listMessages(dmId);
        for (const m of dmMsgs) {
          if (dmPushHlc === ZERO_HLC || compareHLC(m.hlc || '', dmPushHlc) > 0) {
            toPushDms.push(encryptMessageForCloud(m, dmId, baseUrl, this.config.anonKey));
            if (compareHLC(m.hlc || '', maxPushedDmHlc) > 0) maxPushedDmHlc = m.hlc;
          }
        }
      }
      if (toPushDms.length > 0) {
        await this._pushInBatches(`${baseUrl}/rest/v1/messages?on_conflict=id`, toPushDms, 'resolution=ignore-duplicates,return=minimal');
        expenses.updateSyncCheckpoint(DM_BUCKET_ID, CP_MSG_PUSH, maxPushedDmHlc);
      }

      // 3. Best-effort sync cloud_presence (online status + remote peer discovery)
      try {
        await this._pushInBatches(`${baseUrl}/rest/v1/cloud_presence?on_conflict=device_id`, [{
          device_id: this.deviceId,
          device_name: this.deviceName || 'Node Peer',
          is_online: true,
          last_seen_at: new Date().toISOString(),
        }], 'resolution=merge-duplicates,return=minimal');
        const remotePresence = await this._httpRequest('GET', `${baseUrl}/rest/v1/cloud_presence?select=device_id,device_name,is_online,last_seen_at&order=last_seen_at.desc&limit=100`);
        if (Array.isArray(remotePresence)) {
          expenses.upsertCloudPeersBatch(remotePresence);
        }
      } catch (_) {}

      this.config.connected = true;
      this.config.lastError = null;
      this.config.lastSyncTime = new Date().toISOString();
      this._saveConfig();

      if (totalMerged > 0) this.onDataMerged(totalMerged);
      this.onStatusChanged();
      return { success: true, synced: totalMerged, lastSyncTime: this.config.lastSyncTime };
    } catch (err) {
      this.config.connected = false;
      this.config.lastError = err.message;
      this._saveConfig();
      this.onStatusChanged();
      this.log(`Supabase sync error: ${err.message}`);
      return { success: false, synced: totalMerged, error: err.message };
    } finally {
      this.syncing = false;
      if (this.pendingSync) {
        this.pendingSync = false;
        this.scheduleSync();
      }
    }
  }

  async _discoverCloudGroupInvites(localGroupSet) {
    if (!this.isEnabled() || !this.deviceId) return 0;
    const baseUrl = this.config.url;
    const rows = await this._httpRequest(
      'GET',
      `${baseUrl}/rest/v1/members?device_id=eq.${encodeURIComponent(this.deviceId)}&select=group_id`
    );
    if (!Array.isArray(rows) || rows.length === 0) return 0;
    const newIds = [];
    const seen = new Set();
    for (const r of rows) {
      const gid = (r && r.group_id) ? String(r.group_id).trim() : '';
      if (!gid || localGroupSet.has(gid) || seen.has(gid)) continue;
      if (expenses.hasInviteRecord(gid)) continue;
      seen.add(gid);
      newIds.push(gid);
    }
    if (newIds.length === 0) return 0;

    const gRows = await this._httpRequest(
      'GET',
      `${baseUrl}/rest/v1/groups?id=in.${encodeURIComponent(`(${newIds.join(',')})`)}&select=id,name,created_by`
    );
    if (!Array.isArray(gRows) || gRows.length === 0) return 0;

    const inviterNames = {};
    const peers = expenses.listCloudPeers() || [];
    for (const p of peers) {
      if (p.device_id && p.name) inviterNames[p.device_id] = p.name;
    }

    let added = 0;
    for (const g of gRows) {
      const gid = g.id ? String(g.id).trim() : '';
      const gName = g.name ? String(g.name).trim() : '';
      const creator = g.created_by ? String(g.created_by).trim() : '';
      if (!gid || !gName || gName.toLowerCase() === '(syncing...)') continue;
      if (localGroupSet.has(gid) || expenses.hasInviteRecord(gid)) continue;
      expenses.addPendingInvite(gid, gName, inviterNames[creator] || 'A friend', creator);
      added++;
    }
    return added;
  }

  async purgeCloudExpiredMessages() {
    try {
      expenses.purgeExpiredMessages();
      if (!this.isEnabled()) return;
      const baseUrl = this.config.url;
      const retentions = expenses.listAllChatRetentions();
      for (const r of retentions) {
        if (!r.group_id || !r.ttl_seconds) continue;
        const cutoff = expenses.isoMinusSeconds(r.ttl_seconds);
        try {
          await this._httpRequest(
            'DELETE',
            `${baseUrl}/rest/v1/messages?group_id=eq.${encodeURIComponent(r.group_id)}&timestamp=lt.${encodeURIComponent(cutoff)}`
          );
        } catch (_) {}
      }
      // Always prune cloud messages older than 30 days so the free DB never fills up
      const defaultCutoff = expenses.isoMinusSeconds(2592000);
      try {
        await this._httpRequest(
          'DELETE',
          `${baseUrl}/rest/v1/messages?timestamp=lt.${encodeURIComponent(defaultCutoff)}`
        );
      } catch (_) {}
    } catch (_) {}
  }

  async purgeConversationCloud(groupId, ttlSeconds) {
    if (!groupId || !ttlSeconds || !this.isEnabled()) return;
    try {
      const cutoff = expenses.isoMinusSeconds(ttlSeconds);
      await this._httpRequest(
        'DELETE',
        `${this.config.url}/rest/v1/messages?group_id=eq.${encodeURIComponent(groupId)}&timestamp=lt.${encodeURIComponent(cutoff)}`
      );
    } catch (_) {}
  }

  async clearChatEverywhere(groupId) {
    if (!groupId || !this.isEnabled()) return;
    try {
      await this._httpRequest(
        'DELETE',
        `${this.config.url}/rest/v1/messages?group_id=eq.${encodeURIComponent(groupId)}`
      );
    } catch (_) {}
  }

  async fetchRemoteGroupPreview(groupId) {
    if (!this.isEnabled()) return { found: false, error: 'Cloud sync is not enabled' };
    try {
      const baseUrl = this.config.url;
      const gArr = await this._httpRequest('GET', `${baseUrl}/rest/v1/groups?id=eq.${encodeURIComponent(groupId)}&select=*`);
      if (!Array.isArray(gArr) || gArr.length === 0) {
        return { found: false, error: 'Group not found in cloud yet (ask creator to enable Cloud Sync first)' };
      }
      const mArr = await this._httpRequest('GET', `${baseUrl}/rest/v1/members?group_id=eq.${encodeURIComponent(groupId)}&order=joined_at.asc&select=*`);
      return { found: true, group: gArr[0], members: Array.isArray(mArr) ? mArr : [] };
    } catch (err) {
      return { found: false, error: err.message };
    }
  }

  async joinRemoteGroup(groupId, fallbackName, yourName, claimMemberId) {
    try {
      if (this.isEnabled()) {
        const preview = await this.fetchRemoteGroupPreview(groupId);
        if (preview.found && preview.group) {
          const g = preview.group;
          const oldG = expenses.getGroup(g.id);
          const localUpdatedHlc = (oldG && oldG.updated_hlc) ? String(oldG.updated_hlc).trim() : '';
          const remoteUpdatedHlc = g.updated_hlc ? String(g.updated_hlc).trim() : '';
          if (remoteUpdatedHlc && this.hlcClock) this.hlcClock.update(remoteUpdatedHlc);
          expenses.updateGroupInfo(g.id, g.name || fallbackName, g.created_by, g.created_at, remoteUpdatedHlc);
          if (g.group_type !== undefined || g.icon !== undefined || g.trip_start !== undefined || g.trip_end !== undefined) {
            expenses.upsertGroupMetaFromRemote(
              g.id,
              g.group_type || 'other',
              g.icon || '',
              g.trip_start || '',
              g.trip_end || '',
              remoteUpdatedHlc,
              localUpdatedHlc
            );
          }
          for (const rm of (preview.members || [])) {
            expenses.upsertMember(rm.id, rm.group_id, rm.name, rm.device_id, rm.joined_at);
          }
        }
      }
      if (claimMemberId) {
        if (!expenses.getGroup(groupId)) {
          expenses.joinGroupStub(groupId, this.deviceId, yourName || 'Me');
        }
        await this.claimMemberOnCloudAndLocal(groupId, claimMemberId, yourName);
      } else {
        expenses.clearMemberRemoval(groupId, this.deviceId);
        const cur = expenses.getGroup(groupId);
        if (!cur) {
          expenses.joinGroupStub(groupId, this.deviceId, yourName || 'Me');
          if (fallbackName) {
            expenses.updateGroupInfo(groupId, fallbackName, this.deviceId, new Date().toISOString(), '');
          }
        } else {
          expenses.addMember(groupId, yourName || 'Me', this.deviceId);
        }
      }
      if (this.isEnabled()) {
        await this.sync();
      }
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  async _pushMemberRemovalCloud(removal) {
    if (!this.isEnabled() || !removal || !removal.group_id) return;
    const baseUrl = this.config.url;
    if (removal.member_id) {
      try {
        await this._httpRequest('DELETE', `${baseUrl}/rest/v1/members?id=eq.${encodeURIComponent(removal.member_id)}`);
      } catch (_) {}
    }
    if (removal.device_id) {
      try {
        await this._httpRequest(
          'DELETE',
          `${baseUrl}/rest/v1/members?group_id=eq.${encodeURIComponent(removal.group_id)}&device_id=eq.${encodeURIComponent(removal.device_id)}`
        );
      } catch (_) {}
    }
    try {
      await this._httpRequest('POST', `${baseUrl}/rest/v1/member_removals?on_conflict=id`, [removal], { Prefer: 'resolution=merge-duplicates,return=minimal' });
      this.cloudSupportsMemberRemovals = true;
      this.cloudMemberRemovalsRetryAfterMs = 0;
    } catch (remErr) {
      const rMsg = String((remErr && remErr.message) || '');
      if (rMsg.includes('PGRST205') || rMsg.includes('does not exist') || rMsg.includes('404') || rMsg.includes('missing')) {
        this.cloudSupportsMemberRemovals = false;
        this.cloudMemberRemovalsRetryAfterMs = Date.now() + 60000;
      }
    }
  }

  async removeMemberFromCloudAndLocal(groupId, targetMemberId) {
    const res = expenses.removeMemberFromGroup(groupId, targetMemberId, this.deviceId);
    if (!res.success) return res;
    if (this.isEnabled() && res.removal) {
      await this._pushMemberRemovalCloud(res.removal);
      this.scheduleSync();
    }
    return res;
  }

  async leaveGroupOnCloudAndLocal(groupId) {
    const res = expenses.leaveGroup(groupId, this.deviceId);
    if (!res.success) return res;
    if (this.isEnabled() && res.removal) {
      await this._pushMemberRemovalCloud(res.removal);
      this.scheduleSync();
    }
    return res;
  }

  async claimMemberOnCloudAndLocal(groupId, targetMemberId, myName) {
    const res = expenses.claimMemberSlot(this.hlcClock, groupId, targetMemberId, this.deviceId, myName);
    if (!res.success) return res;

    if (this.isEnabled()) {
      try {
        const baseUrl = this.config.url;
        if (res.removedMemberId) {
          await this._httpRequest('DELETE', `${baseUrl}/rest/v1/members?id=eq.${encodeURIComponent(res.removedMemberId)}`);
        }
        const members = expenses.listMembers(groupId);
        const claimed = members.find((m) => m.id === targetMemberId);
        if (claimed) {
          await this._httpRequest('POST', `${baseUrl}/rest/v1/members?on_conflict=id`, [claimed], { Prefer: 'resolution=merge-duplicates,return=minimal' });
        }
        this.scheduleSync();
      } catch (err) {
        this.log(`Deferred claim sync: ${err.message}`);
      }
    }
    return res;
  }

  async _pushInBatches(endpoint, rows, preferHeader) {
    const batchSize = 150;
    for (let i = 0; i < rows.length; i += batchSize) {
      const chunk = rows.slice(i, i + batchSize);
      await this._httpRequest('POST', endpoint, chunk, { Prefer: preferHeader });
    }
  }

  _httpRequest(method, fullUrl, body = null, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
      const parsed = new URL(fullUrl);
      const client = parsed.protocol === 'http:' ? http : https;
      const payload = body !== null ? JSON.stringify(body) : null;

      const headers = {
        apikey: this.config.anonKey,
        Accept: 'application/json',
        ...extraHeaders,
      };
      if (this.config.anonKey && this.config.anonKey.startsWith('eyJ')) {
        headers.Authorization = `Bearer ${this.config.anonKey}`;
      }
      if (payload !== null) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }

      const req = client.request(parsed, { method, headers, timeout: 15000 }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            if (!data.trim()) return resolve([]);
            try { return resolve(JSON.parse(data)); } catch { return resolve([]); }
          }
          let msg = `HTTP ${res.statusCode}`;
          try {
            const errObj = JSON.parse(data);
            if (errObj.message) msg = errObj.message;
          } catch {}
          if (res.statusCode === 404 || msg.includes('PGRST205') || msg.includes('does not exist')) {
            msg = 'Supabase tables missing! Please run supabase_schema.sql in your Supabase SQL Editor.';
          } else if (res.statusCode === 401 || res.statusCode === 403) {
            msg = `Supabase access denied (${res.statusCode}): ${msg}`;
          }
          reject(new Error(msg));
        });
      });
      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy(new Error('Supabase request timed out'));
      });
      if (payload !== null) req.write(payload);
      req.end();
    });
  }
}

module.exports = { SupabaseSyncManager };
