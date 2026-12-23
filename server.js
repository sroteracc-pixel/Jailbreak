require('dotenv').config();
const express = require('express');
const https = require('https');
const WebSocket = require('ws');
const { v4: uuid } = require('uuid');
const path = require('path');
const GAMES = require('./games');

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

    // Create session
    const sid = uuid();
    sessions.set(sid, {
      accessToken: tokenRes.access_token,
      refreshToken: tokenRes.refresh_token,
      expiresAt: Date.now() + tokenRes.expires_in * 1000,
      user,
      activity: null,
      ws: null,
      heartbeatInterval: null,
      sequence: null,
      sessionId: null,
      resumeUrl: null,
    });

    console.log(`[Auth] ${user.username} logged in (${sid.substring(0, 8)})`);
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
