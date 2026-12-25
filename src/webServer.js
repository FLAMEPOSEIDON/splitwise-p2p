/**
 * webServer.js — Local HTTPS and HTTP Web Server with WebSocket Sync Hub.
 *
 * Responsibilities:
 *  1. Serves the Progressive Web App (PWA) over HTTPS so modern browsers
 *     (Chrome, Safari, Firefox, Edge) treat it as a Secure Context.
 *  2. Serves the Root CA certificate (splitwise-root-ca.crt) over both HTTP and HTTPS
 *     with appropriate MIME types for direct 1-tap installation on Android & iOS.
 *  3. Provides a clean REST API for group management, expenses, balances, and settlements.
 *  4. Provides WebSocket (/ws) connection for real-time live synchronization
 *     with browser clients and mesh peers on the local Wi-Fi.
 */

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const url = require('node:url');
const WebSocket = require('ws');

const { ensureCertificates, getLocalIPs } = require('./cert');
const { toSvg } = require('./qrcode');
const { MongoSyncManager } = require('./mongoSync');
const { SupabaseSyncManager } = require('./supabaseSync');
const expenses = require('./expenses');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

class WebServer {
  constructor({ deviceId, deviceName, hlcClock, sync, discovery, httpsPort = 8443, httpPort = 8080 }) {
    this.deviceId = deviceId;
    this.deviceName = deviceName;
    this.hlcClock = hlcClock;
    this.sync = sync;
    this.discovery = discovery;
    this.httpsPort = httpsPort;
    this.httpPort = httpPort;

    this.tlsConfig = null;
    this.httpsServer = null;
    this.httpServer = null;
    this.wss = null;
    this.browserClients = new Set();

    // Initialize MongoDB Cloud Addon (legacy fallback)
    this.mongoSync = new MongoSyncManager({
      hlcClock: this.hlcClock,
      onLog: (msg) => console.log(`[mongo] ${msg}`),
    });

    // Initialize Supabase Online Cloud Sync Bridge
    this.supabaseSync = new SupabaseSyncManager({
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      hlcClock: this.hlcClock,
      onDataMerged: () => this._broadcastBrowserEvent('DATA_MERGED', {}),
      onStatusChanged: () => this._broadcastBrowserEvent('CLOUD_STATUS_CHANGED', this.supabaseSync ? this.supabaseSync.getStatus() : {}),
      onLog: (msg) => console.log(`[supabase] ${msg}`),
    });
  }

  _getMergedPeers() {
    const peerMap = new Map();
    const localPeers = this.discovery ? this.discovery.getPeers() : [];
    for (const p of localPeers) {
      const devId = (p.deviceId || '').trim();
      const name = (p.name || 'Nearby Peer').trim();
      const key = devId ? `dev:${devId}` : `name:${name.toLowerCase()}`;
      peerMap.set(key, { ...p });
    }

    if (this.supabaseSync && this.supabaseSync.isEnabled()) {
      const cloudPeers = expenses.listCloudPeers();
      const nowMs = Date.now();
      for (const cp of cloudPeers) {
        const devId = (cp.device_id || '').trim();
        if (!devId || devId === this.deviceId) continue;
        const name = (cp.name || 'Cloud Peer').trim() || 'Cloud Peer';
        const seenMs = Date.parse(cp.last_seen_at || '');
        const isCloudOnline = Boolean(cp.is_online) && Number.isFinite(seenMs) && (nowMs - seenMs <= 150000);
        const key = `dev:${devId}`;
        let existing = peerMap.get(key);
        if (!existing) {
          for (const candidate of peerMap.values()) {
            if ((candidate.name || '').toLowerCase() === name.toLowerCase()) {
              existing = candidate;
              break;
            }
          }
        }
        if (existing) {
          existing.isCloud = true;
          existing.isCloudOnline = isCloudOnline;
          existing.lastSeenAt = cp.last_seen_at;
          if (!existing.deviceId) existing.deviceId = devId;
        } else {
          peerMap.set(key, {
            deviceId: devId,
            name,
            isCloud: true,
            isCloudOnline,
            lastSeenAt: cp.last_seen_at,
            connected: isCloudOnline,
            type: isCloudOnline ? 'Cloud Online' : 'Cloud Offline',
          });
        }
      }
    }
    return Array.from(peerMap.values());
  }

  start() {
    this.tlsConfig = ensureCertificates();
    try { expenses.purgeExpiredMessages(); } catch (_) {}
    try { expenses.processDueRecurringExpenses(this.hlcClock, this.deviceId); } catch (_) {}

    // 1. Create HTTPS Server (Primary interface for PWA)
    this.httpsServer = https.createServer(
      {
        key: this.tlsConfig.key,
        cert: this.tlsConfig.cert,
      },
      (req, res) => this._handleRequest(req, res, true)
    );

    // Attach WebSocket server for real-time sync with browser clients
    this.wss = new WebSocket.Server({ server: this.httpsServer, path: '/ws' });
    this.wss.on('connection', (ws) => this._handleBrowserSocket(ws));

    // 2. Create HTTP Server (Helper for downloading Root CA and redirection)
    this.httpServer = http.createServer((req, res) => this._handleRequest(req, res, false));

    this.httpsServer.listen(this.httpsPort, '0.0.0.0');
    this.httpServer.listen(this.httpPort, '0.0.0.0');
  }

  stop() {
    if (this.wss) this.wss.close();
    if (this.httpsServer) this.httpsServer.close();
    if (this.httpServer) this.httpServer.close();
  }

  /**
   * Broadcast an update event to all connected web browsers
   * (e.g. when an expense is added or synced).
   */
  _broadcastBrowserEvent(eventType, data = {}) {
    const payload = JSON.stringify({ type: eventType, data });
    for (const client of this.browserClients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  }

  broadcastUpdate(eventType, data = {}) {
    // Notify Cloud Sync Addons if enabled
    if (this.mongoSync) {
      this.mongoSync.notifyLocalChange(eventType, data).catch(() => {});
    }
    if (this.supabaseSync && this.supabaseSync.isEnabled()) {
      this.supabaseSync.scheduleSync();
    }

    this._broadcastBrowserEvent(eventType, data);
  }

  _handleBrowserSocket(ws) {
    this.browserClients.add(ws);

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'PING') {
          ws.send(JSON.stringify({ type: 'PONG' }));
        } else if (msg.type === 'REFRESH_REQUEST') {
          ws.send(JSON.stringify({ type: 'REFRESH_RESPONSE', timestamp: Date.now() }));
        }
      } catch {}
    });

    ws.on('close', () => {
      this.browserClients.delete(ws);
    });

    ws.on('error', () => {
      this.browserClients.delete(ws);
    });
  }

  _isAllowedOrigin(origin) {
    if (!origin) return false;
    try {
      const u = new URL(origin);
      const h = u.hostname.toLowerCase();
      if (h === 'localhost' || h === '127.0.0.1' || h === '::1') return true;
      return getLocalIPs().includes(h);
    } catch {
      return false;
    }
  }

  _handleRequest(req, res, isHttps) {
    const parsed = url.parse(req.url, true);
    const pathname = parsed.pathname;

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');

    const reqOrigin = req.headers.origin;
    if (reqOrigin && this._isAllowedOrigin(reqOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (!isHttps && pathname.startsWith('/api/')) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'HTTPS is required for API endpoints' }));
      return;
    }

    // 1. Certificate Download Endpoints
    if (
      pathname === '/ca.crt' ||
      pathname === '/splitwise-root-ca.crt' ||
      pathname === '/cert'
    ) {
      const caPath = this.tlsConfig.caDownloadPath;
      if (fs.existsSync(caPath)) {
        const certData = fs.readFileSync(caPath);
        res.writeHead(200, {
          'Content-Type': 'application/x-x509-ca-cert',
          'Content-Disposition': 'attachment; filename="splitwise-root-ca.crt"',
          'Content-Length': certData.length,
          'Cache-Control': 'no-cache',
        });
        res.end(certData);
        return;
      }
    }

    // 2. REST API Endpoints
    if (pathname.startsWith('/api/')) {
      this._handleApiRequest(req, res, pathname, parsed.query);
      return;
    }

    // 3. Static Files (PWA)
    this._handleStaticFile(req, res, pathname);
  }

  _handleApiRequest(req, res, pathname, query) {
    const sendJson = (statusCode, data) => {
      res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.end(JSON.stringify(data));
    };

    const parseBody = (callback) => {
      const MAX_BODY_BYTES = 5 * 1024 * 1024;
      let body = '';
      let aborted = false;
      req.on('data', (chunk) => {
        if (aborted) return;
        body += chunk;
        if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) {
          aborted = true;
          req.destroy();
          callback(new Error('Request body too large'));
        }
      });
      req.on('end', () => {
        if (aborted) return;
        try {
          const parsed = body ? JSON.parse(body) : {};
          callback(null, parsed);
        } catch (err) {
          callback(err);
        }
      });
    };

    // GET /api/info
    if (pathname === '/api/info' && req.method === 'GET') {
      const localIPs = getLocalIPs();
      const peers = this._getMergedPeers();
      const connectedCount = this.sync ? this.sync.connectedPeers.size : 0;

      sendJson(200, {
        deviceId: this.deviceId,
        deviceName: this.deviceName,
        localIPs,
        httpsPort: this.httpsPort,
        httpPort: this.httpPort,
        peers,
        connectedCount,
        hasCert: fs.existsSync(this.tlsConfig.caDownloadPath),
        mongoStatus: this.mongoSync ? this.mongoSync.getStatus() : null,
      });
      return;
    }

    // POST /api/device/name
    if (pathname === '/api/device/name' && req.method === 'POST') {
      parseBody((err, body) => {
        if (err || !body || !body.name || !String(body.name).trim()) {
          sendJson(400, { success: false, error: 'Name is required' });
          return;
        }
        const cleaned = String(body.name).trim();
        this.deviceName = cleaned;
        try {
          expenses.updateMemberNameForDevice(this.deviceId, cleaned);
        } catch (_) {}
        if (this.discovery && typeof this.discovery.updateDeviceName === 'function') {
          try { this.discovery.updateDeviceName(cleaned); } catch (_) {}
        }
        if (this.supabaseSync && typeof this.supabaseSync.setDeviceName === 'function') {
          try { this.supabaseSync.setDeviceName(cleaned); } catch (_) {}
        }
        this.broadcastUpdate('PEER_UPDATED', { deviceId: this.deviceId, deviceName: cleaned });
        sendJson(200, { success: true, deviceName: cleaned });
      });
      return;
    }

    // GET /api/qr?text=...
    if (pathname === '/api/qr' && req.method === 'GET') {
      const text = query.text || `https://${getLocalIPs()[0]}:${this.httpsPort}`;
      const svg = toSvg(text);
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml',
        'Cache-Control': 'public, max-age=86400',
      });
      res.end(svg);
      return;
    }

    // GET /api/activity
    if (pathname === '/api/activity' && req.method === 'GET') {
      const targetGroupId = query.groupId || null;
      const limit = parseInt(query.limit, 10) || 100;
      const feed = expenses.getActivityFeed(limit, targetGroupId);
      sendJson(200, feed);
      return;
    }

    // GET /api/version
    if (pathname === '/api/version' && req.method === 'GET') {
      sendJson(200, {
        version: '1.2.0',
        repo: 'FLAMEPOSEIDON/splitwise-p2p',
        branch: 'main',
        downloadUrl: 'https://github.com/FLAMEPOSEIDON/splitwise-p2p/releases/latest/download/SplitwiseP2P.apk',
        releasesApiUrl: 'https://api.github.com/repos/FLAMEPOSEIDON/splitwise-p2p/releases/latest',
        commitsApiUrl: 'https://api.github.com/repos/FLAMEPOSEIDON/splitwise-p2p/commits/main',
        repoUrl: 'https://github.com/FLAMEPOSEIDON/splitwise-p2p',
      });
      return;
    }

    // GET /api/groups
    if (pathname === '/api/groups' && req.method === 'GET') {
      const groups = expenses.listGroups();
      const detailed = groups.map((g) => {
        const members = expenses.listMembers(g.id);
        const expList = expenses.listExpenses(g.id);
        const totalAmount = expList.reduce((sum, e) => sum + e.amount, 0);
        const balances = expenses.computeBalances(g.id);
        const roundedTotal = Math.round(totalAmount * 100) / 100;
        return {
          ...g,
          members,
          expenseCount: expList.length,
          totalAmount: roundedTotal,
          totalSpend: roundedTotal,
          balances,
        };
      });
      sendJson(200, detailed);
      return;
    }

    // POST /api/groups (Create group)
    if (pathname === '/api/groups' && req.method === 'POST') {
      parseBody((err, body) => {
        if (err || !body.name) {
          sendJson(400, { error: 'Group name is required' });
          return;
        }
        const memberName = body.yourName || this.deviceName;
        const initialMembers = Array.isArray(body.initialMembers) ? body.initialMembers : [];
        const group = expenses.createGroup(body.name, this.deviceId, memberName, initialMembers);
        if (body.meta && typeof body.meta === 'object') {
          expenses.setGroupMeta(
            group.id,
            body.meta.groupType || body.meta.group_type || 'other',
            body.meta.icon || '',
            body.meta.tripStart || body.meta.trip_start || '',
            body.meta.tripEnd || body.meta.trip_end || '',
            this.hlcClock
          );
        }
        this.broadcastUpdate('GROUP_CREATED', { groupId: group.id });
        sendJson(201, expenses.getGroup(group.id) || group);
      });
      return;
    }

    // POST /api/groups/join (Join group by ID or remote link)
    if (pathname === '/api/groups/join' && req.method === 'POST') {
      parseBody(async (err, body) => {
        if (err || !body.groupId) {
          sendJson(400, { error: 'Group ID is required' });
          return;
        }
        const gid = body.groupId.trim();
        const memberName = body.yourName || this.deviceName;
        if (this.supabaseSync && this.supabaseSync.isEnabled()) {
          await this.supabaseSync.joinRemoteGroup(gid, body.groupName || '', memberName, body.claimMemberId || null);
        } else {
          expenses.joinGroupStub(gid, this.deviceId, memberName);
          if (body.claimMemberId) {
            expenses.claimMemberSlot(this.hlcClock, gid, body.claimMemberId, this.deviceId, memberName);
          }
        }
        this.broadcastUpdate('GROUP_JOINED', { groupId: gid });
        sendJson(200, { success: true, groupId: gid });
      });
      return;
    }

    // POST /api/groups/:id/claim-member (Link device to an offline placeholder member slot)
    const claimMemberMatch = pathname.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/claim-member$/);
    if (claimMemberMatch && req.method === 'POST') {
      const groupId = claimMemberMatch[1];
      parseBody(async (err, body) => {
        if (err || !body.memberId) {
          sendJson(400, { error: 'memberId is required' });
          return;
        }
        const res = this.supabaseSync
          ? await this.supabaseSync.claimMemberOnCloudAndLocal(groupId, body.memberId, body.name || this.deviceName)
          : expenses.claimMemberSlot(this.hlcClock, groupId, body.memberId, this.deviceId, body.name || this.deviceName);
        this.broadcastUpdate('DATA_MERGED', { groupId });
        sendJson(res.success ? 200 : 400, res);
      });
      return;
    }

    // GET /api/groups/:id
    const groupDetailMatch = pathname.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)$/);
    if (groupDetailMatch && req.method === 'GET') {
      const groupId = groupDetailMatch[1];
      const group = expenses.getGroup(groupId);
      if (!group) {
        sendJson(404, { error: 'Group not found' });
        return;
      }
      const members = expenses.listMembers(groupId);
      const formerMembers = expenses.listFormerMembers(groupId);
      const expList = expenses.listExpenses(groupId);
      const balances = expenses.computeBalances(groupId);
      const settlements = expenses.computePairwiseDebts(groupId);
      const simplifiedSettlements = expenses.simplifyDebts(groupId);

      sendJson(200, {
        group,
        members,
        formerMembers,
        expenses: expList,
        balances,
        settlements,
        simplifiedSettlements,
      });
      return;
    }

    // PUT /api/groups/:id/meta (Customize group type, icon, and trip dates)
    const groupMetaMatch = pathname.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/meta$/);
    if (groupMetaMatch && req.method === 'PUT') {
      const groupId = groupMetaMatch[1];
      parseBody((err, body) => {
        if (err || !body) {
          sendJson(400, { error: 'Invalid payload' });
          return;
        }
        const meta = expenses.setGroupMeta(
          groupId,
          body.groupType || body.group_type || 'other',
          body.icon || '',
          body.tripStart || body.trip_start || '',
          body.tripEnd || body.trip_end || '',
          this.hlcClock
        );
        this.broadcastUpdate('GROUP_UPDATED', { groupId });
        sendJson(200, { success: true, ...meta });
      });
      return;
    }

    // PUT /api/groups/:id (Rename group)
    if (groupDetailMatch && req.method === 'PUT') {
      const groupId = groupDetailMatch[1];
      parseBody((err, body) => {
        if (err || !body.name || !body.name.trim()) {
          sendJson(400, { error: 'Group name is required' });
          return;
        }
        const updated = expenses.renameGroup(groupId, body.name.trim(), this.hlcClock);
        this.broadcastUpdate('GROUP_RENAMED', { groupId, name: body.name.trim() });
        sendJson(200, { success: true, group: updated });
      });
      return;
    }

    // POST /api/groups/:id/leave (Leave group for current device)
    const leaveGroupMatch = pathname.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/leave$/);
    if (leaveGroupMatch && req.method === 'POST') {
      const groupId = leaveGroupMatch[1];
      Promise.resolve(
        this.supabaseSync
          ? this.supabaseSync.leaveGroupOnCloudAndLocal(groupId)
          : expenses.leaveGroup(groupId, this.deviceId)
      ).then((resLeave) => {
        if (resLeave && resLeave.success) {
          this.broadcastUpdate('GROUP_LEFT', { groupId });
          sendJson(200, resLeave);
        } else {
          sendJson(400, resLeave || { success: false, error: 'Could not leave group' });
        }
      });
      return;
    }

    // DELETE /api/groups/:id/members/:memberId (Owner removes a member, or member removes self)
    const removeMemberMatch = pathname.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/members\/([a-zA-Z0-9_-]+)$/);
    if (removeMemberMatch && req.method === 'DELETE') {
      const groupId = removeMemberMatch[1];
      const memberId = removeMemberMatch[2];
      Promise.resolve(
        this.supabaseSync
          ? this.supabaseSync.removeMemberFromCloudAndLocal(groupId, memberId)
          : expenses.removeMemberFromGroup(groupId, memberId, this.deviceId)
      ).then((resRem) => {
        if (resRem && resRem.success) {
          this.broadcastUpdate('MEMBER_REMOVED', { groupId, memberId });
          sendJson(200, resRem);
        } else {
          sendJson(resRem && /owner/i.test(resRem.error || '') ? 403 : 400, resRem || { success: false, error: 'Could not remove member' });
        }
      });
      return;
    }

    // DELETE /api/groups/:id (Delete group and all its data)
    if (groupDetailMatch && req.method === 'DELETE') {
      const groupId = groupDetailMatch[1];
      expenses.deleteGroup(groupId);
      this.broadcastUpdate('GROUP_DELETED', { groupId });
      sendJson(200, { success: true });
      return;
    }

    // POST /api/groups/:id/expenses
    const addExpenseMatch = pathname.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/expenses$/);
    if (addExpenseMatch && req.method === 'POST') {
      const groupId = addExpenseMatch[1];
      parseBody((err, body) => {
        if (err || !body.description || !body.amount || !body.paidBy || !body.splitBetween) {
          sendJson(400, { error: 'Invalid expense parameters' });
          return;
        }
        const amount = parseFloat(body.amount);
        if (isNaN(amount) || amount <= 0) {
          sendJson(400, { error: 'Amount must be a positive number' });
          return;
        }

        const exp = expenses.addExpense(this.hlcClock, {
          groupId,
          description: body.description,
          amount,
          paidBy: body.paidBy,
          splitBetween: body.splitBetween,
          category: body.category || 'General',
          date: body.date || null,
          deviceId: this.deviceId,
        });

        this.broadcastUpdate('EXPENSE_ADDED', { groupId, expense: exp });
        sendJson(201, exp);
      });
      return;
    }

    // POST /api/groups/import-csv
    if (pathname === '/api/groups/import-csv' && req.method === 'POST') {
      parseBody((err, body) => {
        let csvContent = body && body.csv;
        if (!csvContent) {
          // Fallback to checking downloads/export.csv
          const defaultPath = '/data/data/com.termux/files/home/downloads/export.csv';
          if (fs.existsSync(defaultPath)) {
            csvContent = fs.readFileSync(defaultPath, 'utf8');
          }
        }

        if (!csvContent) {
          sendJson(400, { error: 'No CSV content provided or export.csv not found' });
          return;
        }

        try {
          const resImport = expenses.importSplitwiseCsv(this.hlcClock, csvContent, {
            groupId: body && body.groupId,
            groupName: (body && body.groupName) || 'Flat Expenses',
            deviceId: this.deviceId,
          });
          this.broadcastUpdate('GROUP_CREATED', { groupId: resImport.groupId });
          sendJson(200, { success: true, ...resImport });
        } catch (e) {
          sendJson(500, { error: e.message });
        }
      });
      return;
    }

    // GET /api/groups/:id/export-csv
    const exportCsvMatch = pathname.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/export-csv$/);
    if (exportCsvMatch && req.method === 'GET') {
      const groupId = exportCsvMatch[1];
      try {
        const csv = expenses.exportSplitwiseCsv(groupId);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="splitwise_export_${groupId.slice(0, 8)}.csv"`,
        });
        res.end(csv);
      } catch (e) {
        sendJson(404, { error: e.message });
      }
      return;
    }

    // DELETE /api/groups/:id/expenses/:expenseId
    const delExpenseMatch = pathname.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/expenses\/([a-zA-Z0-9_-]+)$/);
    if (delExpenseMatch && req.method === 'DELETE') {
      const groupId = delExpenseMatch[1];
      const expenseId = delExpenseMatch[2];

      expenses.deleteExpense(this.hlcClock, expenseId);
      this.broadcastUpdate('EXPENSE_DELETED', { groupId, expenseId });
      sendJson(200, { success: true });
      return;
    }

    // PUT /api/groups/:id/expenses/:expenseId (Edit expense or payment)
    if (delExpenseMatch && req.method === 'PUT') {
      const groupId = delExpenseMatch[1];
      const expenseId = delExpenseMatch[2];

      parseBody((err, body) => {
        if (err || !body.description || !body.amount || !body.paidBy || !body.splitBetween) {
          sendJson(400, { error: 'Invalid expense parameters' });
          return;
        }
        const amount = parseFloat(body.amount);
        if (isNaN(amount) || amount <= 0) {
          sendJson(400, { error: 'Amount must be a positive number' });
          return;
        }

        const updated = expenses.updateExpense(this.hlcClock, expenseId, {
          description: body.description,
          amount,
          paidBy: body.paidBy,
          splitBetween: body.splitBetween,
          category: body.category || 'General',
          date: body.date || null,
          deviceId: this.deviceId,
        });

        this.broadcastUpdate('EXPENSE_UPDATED', { groupId, expense: updated });
        sendJson(200, updated);
      });
      return;
    }

    // POST /api/groups/:id/settle (Settle debts)
    const settleMatch = pathname.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/settle$/);
    if (settleMatch && req.method === 'POST') {
      const groupId = settleMatch[1];
      parseBody((err, body) => {
        if (err || !body.payerMemberId || !body.receiverMemberId || !body.amount) {
          sendJson(400, { error: 'payerMemberId, receiverMemberId and amount required' });
          return;
        }

        const amount = parseFloat(body.amount);
        const record = expenses.settleDebt(this.hlcClock, {
          groupId,
          payerMemberId: body.payerMemberId,
          receiverMemberId: body.receiverMemberId,
          amount,
          deviceId: this.deviceId,
        });

        this.broadcastUpdate('SETTLEMENT_RECORDED', { groupId, record });
        sendJson(201, record);
      });
      return;
    }

    // GET /api/groups/:id/messages
    const messagesMatch = pathname.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/messages$/);
    if (messagesMatch && req.method === 'GET') {
      const convId = messagesMatch[1];
      const msgs = expenses.listMessages(convId);
      sendJson(200, msgs);
      return;
    }

    // POST /api/groups/:id/messages
    if (messagesMatch && req.method === 'POST') {
      const convId = messagesMatch[1];
      parseBody((err, body) => {
        if (err || !body.text) {
          sendJson(400, { error: 'Message text required' });
          return;
        }
        const senderName = body.senderName || this.deviceName;
        const msg = expenses.addMessage(convId, this.deviceId, senderName, body.text, this.hlcClock);
        this.broadcastUpdate('CHAT_MESSAGE', { groupId: convId, message: msg });
        sendJson(201, msg);
      });
      return;
    }

    // POST /api/groups/:id/messages/clear
    const clearMessagesMatch = pathname.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/messages\/clear$/);
    if (clearMessagesMatch && req.method === 'POST') {
      const convId = clearMessagesMatch[1];
      expenses.clearChatLocally(convId);
      this.broadcastUpdate('CHAT_CLEARED', { groupId: convId });
      sendJson(200, { success: true });
      return;
    }

    // POST /api/groups/:id/messages/clear-everywhere
    const clearEverywhereMatch = pathname.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/messages\/clear-everywhere$/);
    if (clearEverywhereMatch && req.method === 'POST') {
      const convId = clearEverywhereMatch[1];
      expenses.clearChatLocally(convId);
      if (this.supabaseSync && this.supabaseSync.isEnabled()) {
        this.supabaseSync.clearChatEverywhere(convId).catch(() => {});
      }
      this.broadcastUpdate('CHAT_CLEARED', { groupId: convId });
      sendJson(200, { success: true });
      return;
    }

    // GET / POST /api/groups/:id/messages/retention
    const retentionMatch = pathname.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/messages\/retention$/);
    if (retentionMatch && req.method === 'GET') {
      sendJson(200, { ttlSeconds: expenses.getChatRetention(retentionMatch[1]) });
      return;
    }
    if (retentionMatch && req.method === 'POST') {
      const convId = retentionMatch[1];
      parseBody((err, body) => {
        if (err) {
          sendJson(400, { error: 'Invalid JSON' });
          return;
        }
        const ttlSeconds = Math.max(0, parseInt(body.ttlSeconds, 10) || 0);
        const purged = expenses.setChatRetention(convId, ttlSeconds);
        if (ttlSeconds > 0 && this.supabaseSync && this.supabaseSync.isEnabled()) {
          this.supabaseSync.purgeConversationCloud(convId, ttlSeconds).catch(() => {});
        }
        this.broadcastUpdate('DATA_MERGED', { groupId: convId });
        sendJson(200, { success: true, ttlSeconds, purged });
      });
      return;
    }

    // GET /api/chats/summaries
    if (pathname === '/api/chats/summaries' && req.method === 'GET') {
      sendJson(200, expenses.getChatSummaries());
      return;
    }

    // POST /api/groups/:id/archive
    const archiveMatch = pathname.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/archive$/);
    if (archiveMatch && req.method === 'POST') {
      const gid = archiveMatch[1];
      parseBody((err, body) => {
        const archived = Boolean(body && body.archived);
        expenses.setGroupArchived(gid, archived);
        this.broadcastUpdate('DATA_MERGED', { groupId: gid });
        sendJson(200, { success: true, archived });
      });
      return;
    }

    // GET / POST /api/groups/:id/recurring
    const recGroupMatch = pathname.match(/^\/api\/groups\/([a-zA-Z0-9_-]+)\/recurring$/);
    if (recGroupMatch && req.method === 'GET') {
      sendJson(200, expenses.listRecurringExpenses(recGroupMatch[1]));
      return;
    }
    if (recGroupMatch && req.method === 'POST') {
      const gid = recGroupMatch[1];
      parseBody((err, body) => {
        if (err || !body.description || !body.amount) {
          sendJson(400, { error: 'description and amount required' });
          return;
        }
        const rec = expenses.addRecurringExpense({
          groupId: gid,
          description: body.description,
          amount: body.amount,
          paidBy: body.paidBy,
          splitBetween: body.splitBetween || [],
          category: body.category || 'General',
          frequency: body.frequency || 'MONTHLY',
          firstDueDate: body.firstDueDate,
        });
        sendJson(201, rec);
      });
      return;
    }

    // DELETE /api/recurring/:id
    const recDelMatch = pathname.match(/^\/api\/recurring\/([a-zA-Z0-9_-]+)$/);
    if (recDelMatch && req.method === 'DELETE') {
      expenses.deleteRecurringExpense(recDelMatch[1]);
      sendJson(200, { success: true });
      return;
    }

    // GET / POST /api/backup
    if (pathname === '/api/backup' && req.method === 'GET') {
      sendJson(200, expenses.exportFullBackupJson(this.deviceId));
      return;
    }
    if (pathname === '/api/backup' && req.method === 'POST') {
      parseBody((err, body) => {
        if (err) {
          sendJson(400, { error: 'Invalid backup JSON' });
          return;
        }
        try {
          const result = expenses.importFullBackupJson(this.hlcClock, body);
          this.broadcastUpdate('DATA_MERGED', {});
          sendJson(200, result);
        } catch (e) {
          sendJson(400, { success: false, error: e.message });
        }
      });
      return;
    }

    // GET /api/invites
    if (pathname === '/api/invites' && req.method === 'GET') {
      sendJson(200, expenses.listPendingInvites());
      return;
    }

    // POST /api/invites/dismiss
    if (pathname === '/api/invites/dismiss' && req.method === 'POST') {
      parseBody((err, body) => {
        if (body && body.groupId) expenses.dismissInvite(body.groupId);
        sendJson(200, { success: true });
      });
      return;
    }

    // GET /api/peers
    if (pathname === '/api/peers' && req.method === 'GET') {
      const peers = this._getMergedPeers();
      const connected = this.sync ? Array.from(this.sync.connectedPeers) : [];
      sendJson(200, { peers, connected });
      return;
    }

    // POST /api/peers/connect
    if (pathname === '/api/peers/connect' && req.method === 'POST') {
      parseBody((err, body) => {
        if (!body.host || !body.port) {
          sendJson(400, { error: 'host and port required' });
          return;
        }
        if (this.sync) {
          this.sync.connectManual(body.host, parseInt(body.port, 10));
          sendJson(200, { success: true, message: `Connecting to ${body.host}:${body.port}` });
        } else {
          sendJson(500, { error: 'Sync module not ready' });
        }
      });
      return;
    }

    // --- MongoDB Addon Endpoints ---

    // GET /api/addon/mongo
    if (pathname === '/api/addon/mongo' && req.method === 'GET') {
      sendJson(200, this.mongoSync.getStatus());
      return;
    }

    // POST /api/addon/mongo (Save and test config)
    if (pathname === '/api/addon/mongo' && req.method === 'POST') {
      parseBody(async (err, body) => {
        if (err) {
          sendJson(400, { error: 'Invalid JSON body' });
          return;
        }
        const result = await this.mongoSync.saveConfig(body);
        this.broadcastUpdate('MONGO_CONFIG_CHANGED', this.mongoSync.getStatus());
        sendJson(result.success ? 200 : 400, result);
      });
      return;
    }

    // DELETE /api/addon/mongo (Disable addon)
    if (pathname === '/api/addon/mongo' && req.method === 'DELETE') {
      this.mongoSync.saveConfig({ enabled: false }).then((result) => {
        this.broadcastUpdate('MONGO_CONFIG_CHANGED', this.mongoSync.getStatus());
        sendJson(200, result);
      });
      return;
    }

    // POST /api/addon/mongo/sync (Manual sync trigger)
    if (pathname === '/api/addon/mongo/sync' && req.method === 'POST') {
      this.mongoSync.sync().then((result) => {
        this.broadcastUpdate('MONGO_SYNC_COMPLETE', result);
        sendJson(200, result);
      }).catch((err) => {
        sendJson(500, { error: err.message });
      });
      return;
    }

    // --- Supabase Online Cloud Sync Endpoints ---

    // GET /api/addon/supabase
    if (pathname === '/api/addon/supabase' && req.method === 'GET') {
      sendJson(200, this.supabaseSync.getStatus());
      return;
    }

    // POST /api/addon/supabase (Save and test config)
    if (pathname === '/api/addon/supabase' && req.method === 'POST') {
      parseBody(async (err, body) => {
        if (err) {
          sendJson(400, { error: 'Invalid JSON body' });
          return;
        }
        const result = await this.supabaseSync.saveConfig(body);
        this._broadcastBrowserEvent('CLOUD_STATUS_CHANGED', this.supabaseSync.getStatus());
        sendJson(result.success ? 200 : 400, result);
      });
      return;
    }

    // DELETE /api/addon/supabase (Disable cloud sync)
    if (pathname === '/api/addon/supabase' && req.method === 'DELETE') {
      this.supabaseSync.saveConfig({ enabled: false }).then((result) => {
        this._broadcastBrowserEvent('CLOUD_STATUS_CHANGED', this.supabaseSync.getStatus());
        sendJson(200, result);
      });
      return;
    }

    // POST /api/addon/supabase/background (Toggle background always-online on Android)
    if (pathname === '/api/addon/supabase/background' && req.method === 'POST') {
      parseBody((err, body) => {
        if (err) {
          sendJson(400, { error: 'Invalid JSON body' });
          return;
        }
        sendJson(200, { success: true, backgroundSyncEnabled: Boolean(body.enabled) });
      });
      return;
    }

    // POST /api/addon/supabase/sync (Manual cloud delta sync)
    if (pathname === '/api/addon/supabase/sync' && req.method === 'POST') {
      this.supabaseSync.sync().then((result) => {
        this._broadcastBrowserEvent('DATA_MERGED', result);
        sendJson(200, result);
      }).catch((err) => {
        sendJson(500, { success: false, error: err.message });
      });
      return;
    }

    // GET /api/addon/supabase/preview?groupId=...
    if (pathname === '/api/addon/supabase/preview' && req.method === 'GET') {
      const gid = (query.groupId || '').trim();
      if (!gid) {
        sendJson(400, { found: false, error: 'groupId required' });
        return;
      }
      this.supabaseSync.fetchRemoteGroupPreview(gid).then((result) => {
        sendJson(200, result);
      }).catch((err) => {
        sendJson(500, { found: false, error: err.message });
      });
      return;
    }

    sendJson(404, { error: 'API endpoint not found' });
  }

  _handleStaticFile(req, res, pathname) {
    let filePath = pathname === '/' ? '/index.html' : pathname;
    const publicRoot = path.resolve(PUBLIC_DIR);
    const safePath = path.normalize(filePath).replace(/^(\.\.[\/\\])+/, '');
    const fullPath = path.resolve(path.join(publicRoot, safePath));
    if (fullPath !== publicRoot && !fullPath.startsWith(publicRoot + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }

    if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      // Fallback to index.html for SPA client-side routing
      const indexPath = path.join(PUBLIC_DIR, 'index.html');
      if (fs.existsSync(indexPath)) {
        this._sendFile(res, indexPath, 'text/html; charset=utf-8');
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(fullPath).toLowerCase();
    const mimeTypes = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon',
      '.crt': 'application/x-x509-ca-cert',
    };

    const contentType = mimeTypes[ext] || 'application/octet-stream';
    const isServiceWorker = path.basename(fullPath) === 'sw.js';

    const extraHeaders = {};
    if (isServiceWorker) {
      // Service worker must never be cached and needs root scope access
      extraHeaders['Cache-Control'] = 'no-cache, no-store, must-revalidate';
      extraHeaders['Service-Worker-Allowed'] = '/';
    } else if (ext === '.html') {
      extraHeaders['Cache-Control'] = 'no-cache';
    } else {
      extraHeaders['Cache-Control'] = 'public, max-age=3600';
    }

    this._sendFile(res, fullPath, contentType, extraHeaders);
  }

  _sendFile(res, filePath, contentType, extraHeaders = {}) {
    try {
      const data = fs.readFileSync(filePath);
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': data.length,
        ...extraHeaders,
      });
      res.end(data);
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Error loading asset');
    }
  }
}

module.exports = { WebServer };
