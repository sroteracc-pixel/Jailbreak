require('dotenv').config();
const express = require('express');
const https = require('https');
const WebSocket = require('ws');
const { v4: uuid } = require('uuid');
const path = require('path');
const { execSync } = require('child_process');
const fs = require('fs');
let GAMES = require('./games');

// ============================================================
// Auto Updater - checks GitHub for new commits every 5 minutes
// ============================================================
const REPO_OWNER = process.env.REPO_OWNER || 'sroteracc-pixel';
const REPO_NAME = process.env.REPO_NAME || 'Jailbreak';
const UPDATE_BRANCH = process.env.UPDATE_BRANCH || 'main';
let lastCommitSha = null;
let updateLog = [];

function log(msg) {
  const entry = `[${new Date().toISOString()}] ${msg}`;
  console.log(entry);
  updateLog.push(entry);
  if (updateLog.length > 50) updateLog.shift();
}

function checkForUpdates() {
  const url = `/repos/${REPO_OWNER}/${REPO_NAME}/commits/${UPDATE_BRANCH}`;
  discordStyleFetch('api.github.com', url, null, null, (err, data) => {
    if (err || !data || !data.sha) {
      log(`[Updater] Failed to check: ${err || 'no data'}`);
      return;
    }

    if (!lastCommitSha) {
      lastCommitSha = data.sha;
      log(`[Updater] Tracking commit: ${data.sha.substring(0, 7)}`);
      return;
    }

    if (data.sha !== lastCommitSha) {
      log(`[Updater] New commit detected: ${data.sha.substring(0, 7)} (was ${lastCommitSha.substring(0, 7)})`);
      lastCommitSha = data.sha;
      pullAndRestart();
    }
  });
}

function discordStyleFetch(hostname, reqPath, body, token, cb) {
  const req = https.request({
    hostname,
    port: 443,
    path: reqPath,
    method: 'GET',
    headers: { 'User-Agent': 'pablo-rpc-updater', 'Accept': 'application/vnd.github.v3+json' },
  }, (res) => {
    let body = '';
    res.on('data', chunk => body += chunk);
    res.on('end', () => {
      try { cb(null, JSON.parse(body)); } catch (e) { cb(e); }
    });
  });
  req.on('error', (e) => cb(e));
  req.end();
}

function pullAndRestart() {
  try {
    log('[Updater] Pulling latest changes...');
    execSync('git pull origin ' + UPDATE_BRANCH, { cwd: __dirname, timeout: 30000 });
    log('[Updater] Pull complete.');

    // Reload games.js without restart
    try {
      delete require.cache[require.resolve('./games')];
      GAMES = require('./games');
      log(`[Updater] Games reloaded: ${GAMES.reduce((a, c) => a + c.items.length, 0)} games`);
    } catch (e) {
      log(`[Updater] Games reload failed: ${e.message}`);
    }

    // Check if server.js or package.json changed - needs full restart
    const diff = execSync('git diff HEAD~1 --name-only', { cwd: __dirname }).toString();
    if (diff.includes('server.js') || diff.includes('package.json')) {
      log('[Updater] Core files changed - installing deps and restarting...');
      if (diff.includes('package.json')) {
        execSync('npm install', { cwd: __dirname, timeout: 60000 });
      }
      log('[Updater] Restarting process...');
      process.exit(0); // Railway/Render will auto-restart
    } else {
      log('[Updater] Only non-core files changed - hot reloaded.');
    }
  } catch (e) {
    log(`[Updater] Pull failed: ${e.message}`);
  }
}

// Check every 5 minutes
setInterval(checkForUpdates, 5 * 60 * 1000);
// First check after 10 seconds
setTimeout(checkForUpdates, 10000);

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const { DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, DISCORD_REDIRECT_URI } = process.env;
const PORT = process.env.PORT || 3000;

// Store active sessions: { odid visitorId: { token, ws, user, activity, heartbeat } }
const sessions = new Map();

// ============================================================
// Discord API Helper
// ============================================================
function discordAPI(method, path, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request({
      hostname: 'discord.com',
      port: 443,
      path: `/api/v10${path}`,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch { resolve(body); }
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// ============================================================
// OAuth2 Routes
// ============================================================
app.get('/login', (req, res) => {
  const params = new URLSearchParams({
    client_id: DISCORD_CLIENT_ID,
    redirect_uri: DISCORD_REDIRECT_URI,
    response_type: 'code',
    scope: 'identify rpc rpc.activities.write',
  });
  res.redirect(`https://discord.com/api/oauth2/authorize?${params}`);
});

app.get('/callback', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.redirect('/?error=no_code');

  try {
    // Exchange code for token (form-urlencoded)
    const formBody = new URLSearchParams({
      client_id: DISCORD_CLIENT_ID,
      client_secret: DISCORD_CLIENT_SECRET,
      grant_type: 'authorization_code',
      code,
      redirect_uri: DISCORD_REDIRECT_URI,
    }).toString();

    const tokenRes = await new Promise((resolve, reject) => {
      const req = https.request({
        hostname: 'discord.com',
        port: 443,
        path: '/api/v10/oauth2/token',
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(formBody),
        },
      }, (res) => {
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => {
          try { resolve(JSON.parse(body)); } catch { reject(body); }
        });
      });
      req.on('error', reject);
      req.write(formBody);
      req.end();
    });

    if (!tokenRes.access_token) {
      console.error('Token exchange failed:', tokenRes);
      return res.redirect('/?error=token_failed');
    }

    // Get user info
    const user = await discordAPI('GET', '/users/@me', null, tokenRes.access_token);

    // Create session and auto-connect to Gateway
    const sid = uuid();
    sessions.set(sid, {
      accessToken: tokenRes.access_token,
      refreshToken: tokenRes.refresh_token,
      discordToken: tokenRes.access_token,
      expiresAt: Date.now() + tokenRes.expires_in * 1000,
      user,
      activity: null,
      ws: null,
      heartbeatInterval: null,
      sequence: null,
      sessionId: null,
      resumeUrl: null,
    });

    // Auto-connect to Gateway with OAuth2 token
    connectGateway(sid);

    console.log(`[Auth] ${user.username} logged in + auto-connected (${sid.substring(0, 8)})`);
    res.redirect(`/?sid=${sid}`);
  } catch (err) {
    console.error('OAuth error:', err);
    res.redirect('/?error=oauth_failed');
  }
});

// ============================================================
// API Routes
// ============================================================
app.get('/api/me', (req, res) => {
  const sid = req.headers['x-session'];
  const session = sessions.get(sid);
  if (!session) return res.status(401).json({ error: 'Not logged in' });
  res.json({
    user: session.user,
    connected: session.ws && session.ws.readyState === WebSocket.OPEN,
    activity: session.activity,
  });
});

app.get('/api/games', (req, res) => {
  res.json(GAMES);
});

// ============================================================
// Auto Game Adder + Icon Refresher
// ============================================================
function steamSearch(q) {
  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'store.steampowered.com',
      path: `/api/storesearch/?term=${encodeURIComponent(q)}&l=english&cc=US`,
      method: 'GET',
      headers: { 'User-Agent': 'pablo-rpc/2.0' },
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch { resolve({ items: [] }); } });
    });
    req.on('error', () => resolve({ items: [] }));
    req.end();
  });
}

function getEmoji(type) {
  return { 0: '🎮', 1: '📺', 2: '🎵', 3: '🎬', 5: '🏆' }[type] || '🎮';
}

function saveGames() {
  const content = 'module.exports = ' + JSON.stringify(GAMES, null, 2) + ';\n';
  fs.writeFileSync(path.join(__dirname, 'games.js'), content);
  delete require.cache[require.resolve('./games')];
  try {
    execSync('git add games.js && git commit -m "Auto: games updated" && git push origin ' + UPDATE_BRANCH, {
      cwd: __dirname, timeout: 30000, stdio: 'pipe',
    });
    log('[Games] Pushed to GitHub');
  } catch (e) {
    log('[Games] Git push skipped');
  }
}

// Search Steam for games with icons
app.get('/api/games/search', async (req, res) => {
  const q = req.query.q;
  if (!q || q.length < 2) return res.json([]);
  try {
    const results = await steamSearch(q);
    const games = (results.items || []).slice(0, 10).map(item => ({
      name: item.name,
      appId: item.id,
      icon: `https://cdn.cloudflare.steamstatic.com/steam/apps/${item.id}/header.jpg`,
      capsule: `https://cdn.cloudflare.steamstatic.com/steam/apps/${item.id}/capsule_231x87.jpg`,
    }));
    res.json(games);
  } catch (e) {
    res.json([]);
  }
});

// Add a game with its icon
app.post('/api/games/add', (req, res) => {
  const { name, details, state, type, icon, category } = req.body;
  if (!name) return res.status(400).json({ error: 'Name required' });
  const cat = category || 'Custom';
  let catObj = GAMES.find(c => c.cat.toLowerCase() === cat.toLowerCase());
  if (!catObj) { catObj = { cat, items: [] }; GAMES.push(catObj); }
  if (catObj.items.some(g => g.n.toLowerCase() === name.toLowerCase())) {
    return res.status(400).json({ error: 'Already exists' });
  }
  const newGame = { n: name, e: getEmoji(type || 0), d: details || 'Playing', s: state || '', t: type || 0 };
  if (icon) newGame.icon = icon;
  catObj.items.push(newGame);
  saveGames();
  log(`[Games] Added: ${name} → ${cat}`);
  res.json({ ok: true, game: newGame });
});

// Remove a game
app.delete('/api/games/remove', (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'Name required' });
  for (const cat of GAMES) {
    const idx = cat.items.findIndex(g => g.n.toLowerCase() === name.toLowerCase());
    if (idx !== -1) { cat.items.splice(idx, 1); saveGames(); return res.json({ ok: true }); }
  }
  res.status(404).json({ error: 'Not found' });
});

// Icon refresh - updates all game icons from Steam every 24h
async function refreshIcons() {
  log('[Icons] Starting icon refresh...');
  let updated = 0;
  for (const cat of GAMES) {
    for (const game of cat.items) {
      try {
        const results = await steamSearch(game.n);
        const match = (results.items || []).find(i =>
          i.name.toLowerCase() === game.n.toLowerCase() ||
          i.name.toLowerCase().includes(game.n.toLowerCase().split(':')[0])
        );
        if (match) {
          const newIcon = `https://cdn.cloudflare.steamstatic.com/steam/apps/${match.id}/header.jpg`;
          if (game.icon !== newIcon) {
            game.icon = newIcon;
            updated++;
          }
        }
      } catch (e) {}
      // Rate limit: wait 1.5s between searches
      await new Promise(r => setTimeout(r, 1500));
    }
  }
  if (updated > 0) {
    saveGames();
    log(`[Icons] Refreshed ${updated} game icons`);
  } else {
    log('[Icons] All icons up to date');
  }
}

// Refresh icons every 24 hours
setInterval(refreshIcons, 24 * 60 * 60 * 1000);
// First refresh after 1 minute
setTimeout(refreshIcons, 60000);

// Force icon refresh endpoint
app.post('/api/games/refresh-icons', (req, res) => {
  refreshIcons();
  res.json({ ok: true, message: 'Icon refresh started' });
});

app.get('/api/updates', (req, res) => {
  res.json({
    tracking: `${REPO_OWNER}/${REPO_NAME}@${UPDATE_BRANCH}`,
    lastCommit: lastCommitSha ? lastCommitSha.substring(0, 7) : 'checking...',
    log: updateLog.slice(-10),
    gamesCount: GAMES.reduce((a, c) => a + c.items.length, 0),
  });
});

app.post('/api/force-update', (req, res) => {
  checkForUpdates();
  res.json({ ok: true, message: 'Update check triggered' });
});

app.post('/api/connect', (req, res) => {
  const sid = req.headers['x-session'];
  const session = sessions.get(sid);
  if (!session) return res.status(401).json({ error: 'Not logged in' });

  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'Token required' });

  // Store token and connect to Gateway
  session.discordToken = token;
  connectGateway(sid);

  res.json({ ok: true });
});

app.post('/api/push', (req, res) => {
  const sid = req.headers['x-session'];
  const session = sessions.get(sid);
  if (!session) return res.status(401).json({ error: 'Not logged in' });
  if (!session.ws || session.ws.readyState !== WebSocket.OPEN) {
    return res.status(400).json({ error: 'Not connected to Discord' });
  }

  const activity = req.body;
  session.activity = activity;
  sendPresence(session);
  res.json({ ok: true, game: activity.name });
});

app.post('/api/clear', (req, res) => {
  const sid = req.headers['x-session'];
  const session = sessions.get(sid);
  if (!session || !session.ws) return res.status(400).json({ error: 'Not connected' });

  session.activity = null;
  session.ws.send(JSON.stringify({
    op: 3,
    d: { since: null, activities: [], status: 'online', afk: false },
  }));
  res.json({ ok: true });
});

app.post('/api/disconnect', (req, res) => {
  const sid = req.headers['x-session'];
  const session = sessions.get(sid);
  if (!session) return res.status(401).json({ error: 'Not logged in' });
  disconnectGateway(sid);
  res.json({ ok: true });
});

app.get('/api/status', (req, res) => {
  const sid = req.headers['x-session'];
  const session = sessions.get(sid);
  if (!session) return res.status(401).json({ error: 'Not logged in' });
  res.json({
    connected: session.ws && session.ws.readyState === WebSocket.OPEN,
    activity: session.activity,
    uptime: session.connectedAt ? Math.floor((Date.now() - session.connectedAt) / 1000) : 0,
  });
});

// ============================================================
// Gateway Connection Manager
// ============================================================
function connectGateway(sid) {
  const session = sessions.get(sid);
  if (!session || !session.discordToken) return;

  // Close existing connection
  if (session.ws) {
    try { session.ws.close(); } catch {}
  }
  if (session.heartbeatInterval) clearInterval(session.heartbeatInterval);

  const gateway = session.resumeUrl
    ? session.resumeUrl + '/?v=10&encoding=json'
    : 'wss://gateway.discord.gg/?v=10&encoding=json';

  console.log(`[GW] Connecting for ${session.user?.username || sid.substring(0, 8)}...`);

  const ws = new WebSocket(gateway);
  session.ws = ws;

  ws.on('open', () => {
    console.log(`[GW] WebSocket open for ${session.user?.username}`);
  });

  ws.on('message', (data) => {
    const payload = JSON.parse(data);
    const { op, t, d, s } = payload;

    if (s) session.sequence = s;

    switch (op) {
      case 10: // Hello
        const interval = d.heartbeat_interval;

        if (session.heartbeatInterval) clearInterval(session.heartbeatInterval);
        session.heartbeatInterval = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ op: 1, d: session.sequence }));
          }
        }, interval);

        // First heartbeat
        ws.send(JSON.stringify({ op: 1, d: null }));

        // Identify or Resume
        if (session.sessionId && session.resumeUrl) {
          ws.send(JSON.stringify({
            op: 6,
            d: { token: session.discordToken, session_id: session.sessionId, seq: session.sequence },
          }));
        } else {
          ws.send(JSON.stringify({
            op: 2,
            d: {
              token: session.discordToken,
              intents: 0,
              properties: { os: 'linux', browser: 'pablo-rpc', device: 'pablo-rpc' },
            },
          }));
        }
        break;

      case 0: // Dispatch
        if (t === 'READY') {
          session.sessionId = d.session_id;
          session.resumeUrl = d.resume_gateway_url;
          session.connectedAt = Date.now();
          console.log(`[GW] Ready: ${d.user.username} (${d.user.id})`);

          // Push activity if one was set
          if (session.activity) {
            setTimeout(() => sendPresence(session), 1000);
          }
        } else if (t === 'RESUMED') {
          console.log(`[GW] Resumed: ${session.user?.username}`);
          if (session.activity) sendPresence(session);
        }
        break;

      case 7: // Reconnect
        console.log(`[GW] Reconnect requested for ${session.user?.username}`);
        ws.close();
        break;

      case 9: // Invalid session
        console.log(`[GW] Invalid session for ${session.user?.username}`);
        if (!d) {
          session.sessionId = null;
          session.resumeUrl = null;
        }
        setTimeout(() => connectGateway(sid), 5000);
        break;
    }
  });

  ws.on('close', (code) => {
    console.log(`[GW] Closed (${code}) for ${session.user?.username}`);
    if (session.heartbeatInterval) {
      clearInterval(session.heartbeatInterval);
      session.heartbeatInterval = null;
    }

    // Auto-reconnect if session still exists
    if (sessions.has(sid) && session.discordToken) {
      const delay = Math.min(5000 * Math.pow(2, Math.random()), 30000);
      console.log(`[GW] Reconnecting in ${Math.floor(delay / 1000)}s...`);
      setTimeout(() => connectGateway(sid), delay);
    }
  });

  ws.on('error', (err) => {
    console.error(`[GW] Error for ${session.user?.username}:`, err.message);
  });
}

function disconnectGateway(sid) {
  const session = sessions.get(sid);
  if (!session) return;

  if (session.ws) {
    try { session.ws.close(); } catch {}
    session.ws = null;
  }
  if (session.heartbeatInterval) {
    clearInterval(session.heartbeatInterval);
    session.heartbeatInterval = null;
  }
  session.discordToken = null;
  session.sessionId = null;
  session.resumeUrl = null;
}

function sendPresence(session) {
  if (!session.ws || session.ws.readyState !== WebSocket.OPEN || !session.activity) return;

  const a = { ...session.activity };

  // Build timestamps
  if (a._timestamp === 'elapsed') {
    a.timestamps = { start: Math.floor((session.connectedAt || Date.now()) / 1000) };
  } else if (a._timestamp === 'custom' && a._customHours) {
    a.timestamps = { start: Math.floor((Date.now() - a._customHours * 3600000) / 1000) };
  } else if (a._timestamp === 'countdown' && a._countdownMins) {
    a.timestamps = { end: Math.floor((Date.now() + a._countdownMins * 60000) / 1000) };
  }

  // Clean internal fields
  delete a._timestamp;
  delete a._customHours;
  delete a._countdownMins;

  session.ws.send(JSON.stringify({
    op: 3,
    d: { since: null, activities: [a], status: 'online', afk: false },
  }));

  console.log(`[RPC] Set: ${a.name} for ${session.user?.username}`);
}

// Refresh presence every 30 minutes for all active sessions
setInterval(() => {
  sessions.forEach((session, sid) => {
    if (session.ws && session.ws.readyState === WebSocket.OPEN && session.activity) {
      sendPresence(session);
    }
  });
}, 30 * 60 * 1000);

// ============================================================
// Start
// ============================================================
app.listen(PORT, () => {
  console.log(`Pablo RPC server running on port ${PORT}`);
  console.log(`Client ID: ${DISCORD_CLIENT_ID}`);
  console.log(`Redirect: ${DISCORD_REDIRECT_URI}`);
});
