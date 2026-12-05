#!/usr/bin/env node
'use strict';

const { Command } = require('commander');
const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');
const { exec } = require('child_process');

const PRIMARY_HOST = 'https://app.vpntool.abrdns.com';
const FALLBACK_HOST = 'https://vpn-tool.onrender.com';
const DEFAULT_TOKEN_FILE = path.join(os.homedir(), '.vpn-tool', 'session.json');

function resolveTokenFile(customPath) {
  if (customPath) return path.resolve(customPath);
  if (process.env.VPN_TOOL_TOKEN_FILE) return path.resolve(process.env.VPN_TOOL_TOKEN_FILE);
  return DEFAULT_TOKEN_FILE;
}

function loadTokenStore(tokenFile) {
  try {
    if (!fs.existsSync(tokenFile)) return {};
    return JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
  } catch {
    return {};
  }
}

function saveTokenStore(tokenFile, store) {
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  fs.writeFileSync(tokenFile, JSON.stringify(store, null, 2), 'utf8');
}

function normalizeUrl(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(trimmed)) return `https://${trimmed}`;
  return trimmed;
}

async function resolveBaseUrl(explicitHostname) {
  if (explicitHostname) {
    return normalizeUrl(explicitHostname);
  }
  const primary = normalizeUrl(PRIMARY_HOST);
  const fallback = normalizeUrl(FALLBACK_HOST);

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const res = await fetch(`${primary}/api/healthz`, { signal: controller.signal });
    clearTimeout(timer);
    if (res.ok) return primary;
  } catch {
    // Fall through to fallback host
  }
  return fallback;
}

function promptInput(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: Boolean(process.stdin.isTTY)
    });

    if (hidden && process.stdin.isTTY) {
      rl._writeToOutput = function _writeToOutput(str) {
        if (str.includes('\n') || str.includes('\r')) {
          rl.output.write(str);
        } else {
          rl.output.write('*');
        }
      };
    }

    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function openBrowser(url) {
  const cmd =
    process.platform === 'darwin'
      ? `open "${url}"`
      : process.platform === 'win32'
      ? `start "" "${url}"`
      : `xdg-open "${url}" >/dev/null 2>&1 &`;
  exec(cmd, () => {});
}

function getAuthHeader(opts, store, baseUrl) {
  if (opts.apiKey && opts.apiSecret) {
    return `sso-key ${opts.apiKey}:${opts.apiSecret}`;
  }
  if (opts.token) {
    return opts.token.startsWith('Bearer ') || opts.token.startsWith('sso-key ')
      ? opts.token
      : `Bearer ${opts.token}`;
  }

  const hostEntry = store[baseUrl] || {};
  if (hostEntry.ssoAuth) {
    return hostEntry.ssoAuth;
  }
  if (hostEntry.accessToken) {
    return `Bearer ${hostEntry.accessToken}`;
  }

  // Fallback: check other saved hosts in session store
  for (const entry of Object.values(store)) {
    if (entry && entry.ssoAuth) return entry.ssoAuth;
    if (entry && entry.accessToken) return `Bearer ${entry.accessToken}`;
  }

  return null;
}

async function apiRequest(baseUrl, endpoint, { method = 'GET', body, authHeader } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (authHeader) headers.Authorization = authHeader;

  try {
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }

    if (!res.ok) {
      console.error(`✗ API call failed (${res.status} ${method} ${endpoint})`);
      console.error(JSON.stringify(json, null, 2));
      process.exitCode = 1;
      return null;
    }
    return json;
  } catch (err) {
    console.error(`✗ API call failed (${method} ${endpoint}): ${err.message}`);
    process.exitCode = 1;
    return null;
  }
}

const program = new Command();

program
  .name('vpn-tool')
  .description('CLI for OAuth 2.0, SSO API keys, and VPN API')
  .version('1.1.0')
  .option('--hostname <url>', 'Target server hostname or URL')
  .option('--token <token>', 'Bearer JWT or sso-key override')
  .option('--token-file <path>', 'Path to token storage JSON file');

// ==========================================
// TOP-LEVEL COMMANDS
// ==========================================
program
  .command('healthz')
  .description('Check server health (/api/healthz)')
  .action(async function () {
    const baseUrl = await resolveBaseUrl(this.parent.opts().hostname);
    const data = await apiRequest(baseUrl, '/api/healthz');
    if (data) {
      console.log(`✓ Healthy (${baseUrl})`);
      console.log(JSON.stringify(data, null, 2));
    }
  });

program
  .command('discovery')
  .description('Fetch OAuth 2.0 Authorization Server Metadata (/.well-known/oauth-authorization-server)')
  .action(async function () {
    const baseUrl = await resolveBaseUrl(this.parent.opts().hostname);
    const data = await apiRequest(baseUrl, '/.well-known/oauth-authorization-server');
    if (data) {
      console.log(`✓ OAuth Discovery (${baseUrl})`);
      console.log(JSON.stringify(data, null, 2));
    }
  });

program
  .command('countries')
  .description('List available VPN countries with flags (/api/vpn/countries)')
  .action(async function () {
    const baseUrl = await resolveBaseUrl(this.parent.opts().hostname);
    const data = await apiRequest(baseUrl, '/api/vpn/countries');
    if (data) {
      console.log(JSON.stringify(data, null, 2));
    }
  });

program
  .command('connect')
  .description('Connect VPN to a country (/api/vpn/connect)')
  .option('-c, --country <code>', 'Country code (e.g. JP, DE, US)', 'JP')
  .option('--api-key <key>', 'SSO API key')
  .option('--api-secret <secret>', 'SSO API secret')
  .action(async function (cmdOpts) {
    const rootOpts = this.parent.opts();
    const tokenFile = resolveTokenFile(rootOpts.tokenFile);
    const baseUrl = await resolveBaseUrl(rootOpts.hostname);
    const store = loadTokenStore(tokenFile);
    const authHeader = getAuthHeader({ ...rootOpts, ...cmdOpts }, store, baseUrl);

    const data = await apiRequest(baseUrl, '/api/vpn/connect', {
      method: 'POST',
      authHeader,
      body: { countryCode: cmdOpts.country }
    });
    if (data) {
      console.log(`✓ Connected to ${cmdOpts.country.toUpperCase()}`);
      console.log(JSON.stringify(data, null, 2));
    }
  });

program
  .command('disconnect')
  .description('Disconnect VPN (/api/vpn/disconnect)')
  .option('--api-key <key>', 'SSO API key')
  .option('--api-secret <secret>', 'SSO API secret')
  .action(async function (cmdOpts) {
    const rootOpts = this.parent.opts();
    const tokenFile = resolveTokenFile(rootOpts.tokenFile);
    const baseUrl = await resolveBaseUrl(rootOpts.hostname);
    const store = loadTokenStore(tokenFile);
    const authHeader = getAuthHeader({ ...rootOpts, ...cmdOpts }, store, baseUrl);

    const data = await apiRequest(baseUrl, '/api/vpn/disconnect', {
      method: 'POST',
      authHeader
    });
    if (data) {
      console.log('✓ VPN disconnected');
      console.log(JSON.stringify(data, null, 2));
    }
  });

program
  .command('status')
  .description('Check VPN status (/api/vpn/status)')
  .option('--api-key <key>', 'SSO API key')
  .option('--api-secret <secret>', 'SSO API secret')
  .action(async function (cmdOpts) {
    const rootOpts = this.parent.opts();
    const tokenFile = resolveTokenFile(rootOpts.tokenFile);
    const baseUrl = await resolveBaseUrl(rootOpts.hostname);
    const store = loadTokenStore(tokenFile);
    const authHeader = getAuthHeader({ ...rootOpts, ...cmdOpts }, store, baseUrl);

    const data = await apiRequest(baseUrl, '/api/vpn/status', { authHeader });
    if (data) {
      console.log(JSON.stringify(data, null, 2));
    }
  });

program
  .command('ip')
  .description('Check current VPN IP (/api/vpn/ip)')
  .action(async function () {
    const baseUrl = await resolveBaseUrl(this.parent.opts().hostname);
    const data = await apiRequest(baseUrl, '/api/vpn/ip');
    if (data) {
      console.log(JSON.stringify(data, null, 2));
    }
  });

program
  .command('version')
  .description('Check VPN version (/api/vpn/version)')
  .action(async function () {
    const baseUrl = await resolveBaseUrl(this.parent.opts().hostname);
    const data = await apiRequest(baseUrl, '/api/vpn/version');
    if (data) {
      console.log(JSON.stringify(data, null, 2));
    }
  });

program
  .command('logs')
  .description('View VPN logs (/api/vpn/logs)')
  .option('--api-key <key>', 'SSO API key')
  .option('--api-secret <secret>', 'SSO API secret')
  .action(async function (cmdOpts) {
    const rootOpts = this.parent.opts();
    const tokenFile = resolveTokenFile(rootOpts.tokenFile);
    const baseUrl = await resolveBaseUrl(rootOpts.hostname);
    const store = loadTokenStore(tokenFile);
    const authHeader = getAuthHeader({ ...rootOpts, ...cmdOpts }, store, baseUrl);

    const data = await apiRequest(baseUrl, '/api/vpn/logs', { authHeader });
    if (data) {
      console.log(JSON.stringify(data, null, 2));
    }
  });

const testCmd = program.command('test').description('VPN diagnostic tests');
testCmd
  .command('sleep')
  .description('Test sleep endpoint (/api/vpn/test/sleep)')
  .option('--ms <ms>', 'Milliseconds to sleep', '500')
  .action(async function (cmdOpts) {
    const baseUrl = await resolveBaseUrl(this.parent.parent.opts().hostname);
    const ms = Number(cmdOpts.ms || 500);
    const data = await apiRequest(baseUrl, `/api/vpn/test/sleep?ms=${encodeURIComponent(ms)}`);
    if (data) {
      console.log(`✓ Sleep test completed (${ms}ms)`);
      console.log(JSON.stringify(data, null, 2));
    }
  });

// ==========================================
// AUTH SUBCOMMAND
// ==========================================
const authCmd = program.command('auth').description('Authentication, accounts, scopes, and tokens');

authCmd
  .command('list')
  .description('List registered accounts (/list)')
  .action(async function () {
    const baseUrl = await resolveBaseUrl(this.parent.parent.opts().hostname);
    const data = await apiRequest(baseUrl, '/list');
    if (data) {
      console.log(JSON.stringify(data, null, 2));
    }
  });

authCmd
  .command('scope')
  .description('List OAuth scopes including vpn (/scope)')
  .action(async function () {
    const baseUrl = await resolveBaseUrl(this.parent.parent.opts().hostname);
    const data = await apiRequest(baseUrl, '/scope');
    if (data) {
      console.log(JSON.stringify(data, null, 2));
    }
  });

authCmd
  .command('register')
  .description('Register a new account (/register)')
  .option('-u, --username <username>', 'Username')
  .option('-p, --password <password>', 'Password')
  .action(async function (cmdOpts) {
    const baseUrl = await resolveBaseUrl(this.parent.parent.opts().hostname);
    const username = cmdOpts.username || (await promptInput('Enter username: '));
    const password = cmdOpts.password || (await promptInput('Enter password: ', { hidden: true }));

    const data = await apiRequest(baseUrl, '/register', {
      method: 'POST',
      body: { username, password }
    });
    if (data) {
      console.log(`✓ Registered user '${username}'`);
      console.log(JSON.stringify(data, null, 2));
    }
  });

authCmd
  .command('login')
  .description('Login via username/password, --device flow, or --api-key/--api-secret')
  .option('-u, --username <username>', 'Username')
  .option('-p, --password <password>', 'Password')
  .option('--scope <scope>', 'OAuth scope', 'openid profile vpn')
  .option('--device', 'Use OAuth 2.0 Device Flow')
  .option('--client-id <clientId>', 'OAuth client_id (prompts if omitted for device flow)')
  .option('--api-key <key>', 'SSO API key')
  .option('--api-secret <secret>', 'SSO API secret')
  .option('--hostname <url>', 'Target server hostname')
  .action(async function (cmdOpts) {
    const rootOpts = this.parent.parent.opts();
    const tokenFile = resolveTokenFile(rootOpts.tokenFile);
    const baseUrl = await resolveBaseUrl(cmdOpts.hostname || rootOpts.hostname);
    const store = loadTokenStore(tokenFile);
    store[baseUrl] = store[baseUrl] || {};

    if (cmdOpts.apiKey || cmdOpts.apiSecret) {
      const apiKey = cmdOpts.apiKey || (await promptInput('Enter API key: '));
      const apiSecret = cmdOpts.apiSecret || (await promptInput('Enter API secret: ', { hidden: true }));
      store[baseUrl].ssoAuth = `sso-key ${apiKey}:${apiSecret}`;
      store[baseUrl].updatedAt = new Date().toISOString();
      saveTokenStore(tokenFile, store);
      console.log(`✓ Token saved to ${tokenFile}`);
      return;
    }

    if (cmdOpts.device) {
      let clientId = cmdOpts.clientId || store[baseUrl].clientId;
      if (!clientId) {
        clientId = await promptInput('Enter client id: ');
      }
      if (!clientId) {
        console.error('✗ Client ID is required for device flow');
        process.exitCode = 1;
        return;
      }
      store[baseUrl].clientId = clientId;
      saveTokenStore(tokenFile, store);

      const devRes = await apiRequest(baseUrl, '/oauth/device/code', {
        method: 'POST',
        body: { client_id: clientId, scope: cmdOpts.scope }
      });
      if (!devRes) return;

      const verifyUrl = devRes.verification_uri_complete || `${baseUrl}/device?user_code=${devRes.user_code}`;
      console.log(`✓ Device code generated`);
      console.log(`User Code: ${devRes.user_code}`);
      console.log(`Verification URL: ${verifyUrl}`);
      openBrowser(verifyUrl);

      const intervalMs = (devRes.interval || 5) * 1000;
      const expiresAt = Date.now() + (devRes.expires_in || 600) * 1000;

      while (Date.now() < expiresAt) {
        await new Promise((r) => setTimeout(r, intervalMs));
        const res = await fetch(`${baseUrl}/oauth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: devRes.device_code,
            client_id: clientId,
            redirect_uri: `${baseUrl}/callback`
          })
        });
        const tokenData = await res.json();
        if (res.ok && tokenData.access_token) {
          store[baseUrl].accessToken = tokenData.access_token;
          store[baseUrl].scope = tokenData.scope || cmdOpts.scope;
          store[baseUrl].updatedAt = new Date().toISOString();
          saveTokenStore(tokenFile, store);
          console.log(`\n✓ Token saved to ${tokenFile}`);
          return;
        }
        if (tokenData.error === 'authorization_pending' || tokenData.error === 'slow_down') {
          process.stdout.write('.');
          continue;
        }
        console.error(`\n✗ Device authorization failed: ${JSON.stringify(tokenData)}`);
        process.exitCode = 1;
        return;
      }
      console.error('\n✗ Device code expired');
      process.exitCode = 1;
      return;
    }

    const username = cmdOpts.username || (await promptInput('Enter username: '));
    const password = cmdOpts.password || (await promptInput('Enter password: ', { hidden: true }));

    const loginRes = await apiRequest(baseUrl, '/login', {
      method: 'POST',
      body: { username, password, scope: cmdOpts.scope }
    });
    if (loginRes && loginRes.access_token) {
      store[baseUrl].accessToken = loginRes.access_token;
      store[baseUrl].username = username;
      store[baseUrl].scope = cmdOpts.scope;
      store[baseUrl].updatedAt = new Date().toISOString();
      saveTokenStore(tokenFile, store);
      console.log(`✓ Token saved to ${tokenFile}`);
    }
  });

authCmd
  .command('status')
  .description('Check authentication status (/api/v4/user and /api/whoami)')
  .option('--show-token', 'Print active or stored token')
  .option('--all', 'Show /api/v4/user, /api/whoami, and stored token file')
  .option('--hostname <url>', 'Target server hostname')
  .option('--api-key <key>', 'SSO API key')
  .option('--api-secret <secret>', 'SSO API secret')
  .action(async function (cmdOpts) {
    const rootOpts = this.parent.parent.opts();
    const tokenFile = resolveTokenFile(rootOpts.tokenFile);
    const store = loadTokenStore(tokenFile);
    const baseUrl = await resolveBaseUrl(cmdOpts.hostname || rootOpts.hostname);
    const authHeader = getAuthHeader({ ...rootOpts, ...cmdOpts }, store, baseUrl);

    console.log(`Token file: ${tokenFile}`);

    if (cmdOpts.all) {
      console.log('--- Stored Token File ---');
      console.log(JSON.stringify(store, null, 2));
    }

    if (!authHeader) {
      console.error(`✗ Not authenticated for ${baseUrl}`);
      process.exitCode = 1;
      return;
    }

    const userRes = await apiRequest(baseUrl, '/api/v4/user', { authHeader });
    if (!userRes) return;

    console.log(`✓ Authenticated (${baseUrl})`);
    console.log(JSON.stringify(userRes, null, 2));

    if (cmdOpts.all) {
      const whoRes = await apiRequest(baseUrl, '/api/whoami', { authHeader });
      if (whoRes) {
        console.log('--- /api/whoami ---');
        console.log(JSON.stringify(whoRes, null, 2));
      }
    }

    if (cmdOpts.showToken) {
      console.log(`Token: ${authHeader}`);
    }
  });

authCmd
  .command('logout')
  .description('Logout and clear saved token (/logout)')
  .option('--hostname <url>', 'Target server hostname')
  .option('--api-key <key>', 'SSO API key')
  .option('--api-secret <secret>', 'SSO API secret')
  .action(async function (cmdOpts) {
    const rootOpts = this.parent.parent.opts();
    const tokenFile = resolveTokenFile(rootOpts.tokenFile);
    const store = loadTokenStore(tokenFile);
    const baseUrl = await resolveBaseUrl(cmdOpts.hostname || rootOpts.hostname);
    const authHeader = getAuthHeader({ ...rootOpts, ...cmdOpts }, store, baseUrl);

    if (authHeader) {
      await apiRequest(baseUrl, '/logout', { method: 'POST', authHeader });
    } else {
      console.log(`! No active token found for ${baseUrl}; clearing local session only`);
    }

    if (store[baseUrl]) {
      delete store[baseUrl].accessToken;
      delete store[baseUrl].ssoAuth;
      saveTokenStore(tokenFile, store);
    }
    console.log(`✓ Logged out from ${baseUrl}`);
  });

// ==========================================
// OAUTH APPS SUBCOMMAND
// ==========================================
const oauthAppsCmd = program.command('oauth-apps').description('Manage OAuth 2.0 applications');

oauthAppsCmd
  .command('create')
  .description('Create an OAuth 2.0 app (/oauth/apps)')
  .option('-n, --name <name>', 'App name', 'CLI VPN App')
  .option('-r, --redirect-uri <uri>', 'Redirect URI')
  .action(async function (cmdOpts) {
    const rootOpts = this.parent.parent.opts();
    const tokenFile = resolveTokenFile(rootOpts.tokenFile);
    const baseUrl = await resolveBaseUrl(rootOpts.hostname);
    const data = await apiRequest(baseUrl, '/oauth/apps', {
      method: 'POST',
      body: {
        name: cmdOpts.name,
        redirect_uri: cmdOpts.redirectUri || `${baseUrl}/callback`
      }
    });
    if (data) {
      const store = loadTokenStore(tokenFile);
      store[baseUrl] = store[baseUrl] || {};
      store[baseUrl].clientId = data.client_id;
      saveTokenStore(tokenFile, store);
      console.log('✓ Created OAuth App');
      console.log(JSON.stringify(data, null, 2));
    }
  });

oauthAppsCmd
  .command('list')
  .description('List OAuth 2.0 apps (/oauth/apps)')
  .action(async function () {
    const baseUrl = await resolveBaseUrl(this.parent.parent.opts().hostname);
    const data = await apiRequest(baseUrl, '/oauth/apps');
    if (data) {
      console.log(JSON.stringify(data, null, 2));
    }
  });

oauthAppsCmd
  .command('delete')
  .description('Delete an OAuth 2.0 app by client_id (/oauth/apps/:clientId)')
  .argument('[clientId]', 'OAuth client_id (prompts if omitted)')
  .action(async function (clientId) {
    const baseUrl = await resolveBaseUrl(this.parent.parent.opts().hostname);
    const id = clientId || (await promptInput('Enter client id: '));
    if (!id) {
      console.error('✗ Client ID is required');
      process.exitCode = 1;
      return;
    }
    const data = await apiRequest(baseUrl, `/oauth/apps/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    });
    if (data) {
      console.log(`✓ Deleted OAuth App ${id}`);
      console.log(JSON.stringify(data, null, 2));
    }
  });

// ==========================================
// KEYS SUBCOMMAND
// ==========================================
const keysCmd = program.command('keys').description('Manage SSO API keys (/api/keys)');

keysCmd
  .command('create')
  .description('Create an API key and secret (/api/keys)')
  .option('-n, --name <name>', 'Key label', 'Curl SSO Key')
  .option('--save', 'Save generated sso-key to token file')
  .action(async function (cmdOpts) {
    const rootOpts = this.parent.parent.opts();
    const tokenFile = resolveTokenFile(rootOpts.tokenFile);
    const baseUrl = await resolveBaseUrl(rootOpts.hostname);
    const store = loadTokenStore(tokenFile);
    const authHeader = getAuthHeader(rootOpts, store, baseUrl);

    const data = await apiRequest(baseUrl, '/api/keys', {
      method: 'POST',
      authHeader,
      body: { name: cmdOpts.name }
    });
    if (data) {
      console.log('✓ Created API key');
      console.log(JSON.stringify(data, null, 2));
      if (cmdOpts.save && data.api_key && data.api_secret) {
        store[baseUrl] = store[baseUrl] || {};
        store[baseUrl].ssoAuth = `sso-key ${data.api_key}:${data.api_secret}`;
        saveTokenStore(tokenFile, store);
        console.log(`✓ Token saved to ${tokenFile}`);
      }
    }
  });

keysCmd
  .command('list')
  .description('List API keys (/api/keys)')
  .action(async function () {
    const rootOpts = this.parent.parent.opts();
    const tokenFile = resolveTokenFile(rootOpts.tokenFile);
    const baseUrl = await resolveBaseUrl(rootOpts.hostname);
    const store = loadTokenStore(tokenFile);
    const authHeader = getAuthHeader(rootOpts, store, baseUrl);

    const data = await apiRequest(baseUrl, '/api/keys', { authHeader });
    if (data) {
      console.log(JSON.stringify(data, null, 2));
    }
  });

keysCmd
  .command('delete')
  .description('Delete an API key by api_key (/api/keys/:apiKey)')
  .argument('[apiKey]', 'API key ID (prompts if omitted)')
  .action(async function (apiKey) {
    const rootOpts = this.parent.parent.opts();
    const tokenFile = resolveTokenFile(rootOpts.tokenFile);
    const baseUrl = await resolveBaseUrl(rootOpts.hostname);
    const store = loadTokenStore(tokenFile);
    const authHeader = getAuthHeader(rootOpts, store, baseUrl);
    const keyToDelete = apiKey || (await promptInput('Enter api_key: '));

    if (!keyToDelete) {
      console.error('✗ API key is required');
      process.exitCode = 1;
      return;
    }

    const data = await apiRequest(baseUrl, `/api/keys/${encodeURIComponent(keyToDelete)}`, {
      method: 'DELETE',
      authHeader
    });
    if (data) {
      console.log(`✓ Deleted API key ${keyToDelete}`);
      console.log(JSON.stringify(data, null, 2));
    }
  });

program.parseAsync(process.argv);
