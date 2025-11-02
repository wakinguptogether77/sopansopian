#!/usr/bin/env node

const axios = require('axios');
const fs = require('fs-extra');
const path = require('path');
const dotenv = require('dotenv');
const { ethers } = require('ethers');
const { ProxyAgent } = require('proxy-agent');

dotenv.config();

// -----------------------------------------------------------------------------
// CONFIG LOADING
// -----------------------------------------------------------------------------
const CONFIG_PATH = path.join(__dirname, 'config.json');
let CONFIG;

try {
  CONFIG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
} catch (error) {
  console.error('❌ Failed to read config.json:', error.message);
  process.exit(1);
}

function applyEnvOverrides(baseConfig) {
  const config = JSON.parse(JSON.stringify(baseConfig));

  if (process.env.WALLETS_PER_RUN) {
    const parsed = parseInt(process.env.WALLETS_PER_RUN, 10);
    if (!Number.isNaN(parsed) && parsed > 0) {
      config.walletsPerRun = parsed;
    }
  }

  if (process.env.REFERRAL_CODE) {
    config.referral.code = process.env.REFERRAL_CODE;
  }

  if (process.env.REFERRAL_LANDING) {
    config.referral.landingUrl = process.env.REFERRAL_LANDING;
  }

  if (process.env.REQUEST_TIMEOUT) {
    const parsed = parseInt(process.env.REQUEST_TIMEOUT, 10);
    if (!Number.isNaN(parsed) && parsed > 0) {
      config.network.requestTimeout = parsed;
    }
  }

  if (process.env.GLOBAL_PROXY) {
    config.proxies = config.proxies || {};
    config.proxies.global = process.env.GLOBAL_PROXY;
  }

  return config;
}

CONFIG = applyEnvOverrides(CONFIG);

const WALLET_CSV_PATH = path.resolve(__dirname, CONFIG.storage.walletCsvPath);

// -----------------------------------------------------------------------------
// PROXY HANDLING
// -----------------------------------------------------------------------------
function loadProxies(proxyConfig) {
  const proxies = [];

  if (proxyConfig?.global) {
    proxies.push(proxyConfig.global);
    return proxies;
  }

  const proxyFile = proxyConfig?.proxyFile
    ? path.resolve(__dirname, proxyConfig.proxyFile)
    : path.resolve(__dirname, 'proxy.txt');

  if (!fs.existsSync(proxyFile)) {
    return proxies;
  }

  try {
    const lines = fs.readFileSync(proxyFile, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));

    for (const line of lines) {
      const normalized = line.startsWith('http://') || line.startsWith('https://')
        ? line
        : `http://${line}`;
      proxies.push(normalized);
    }
  } catch (error) {
    console.warn('⚠️  Failed to load proxies:', error.message);
  }

  return proxies;
}

const PROXIES = loadProxies(CONFIG.proxies);

function selectProxy(index) {
  if (!PROXIES.length) {
    return null;
  }

  if (CONFIG.proxies?.global) {
    return CONFIG.proxies.global;
  }

  const mode = CONFIG.proxies?.mode || 'sequential';

  if (mode === 'random') {
    const pick = PROXIES[Math.floor(Math.random() * PROXIES.length)];
    return pick;
  }

  // Sequential rotation
  return PROXIES[index % PROXIES.length];
}

function buildAgent(proxyUrl) {
  if (!proxyUrl) {
    return undefined;
  }

  try {
    return new ProxyAgent(proxyUrl);
  } catch (error) {
    console.warn(`⚠️  Invalid proxy URL "${proxyUrl}":`, error.message);
    return undefined;
  }
}

// -----------------------------------------------------------------------------
// HTTP CLIENT
// -----------------------------------------------------------------------------
function buildScoreClient(proxyUrl) {
  const agent = buildAgent(proxyUrl);
  const headers = {
    accept: 'application/json, text/plain, */*',
    'accept-language': CONFIG.headers.acceptLanguage,
    'content-type': 'application/json',
    origin: 'https://prime-beta.sova.io',
    referer: CONFIG.referral.landingUrl,
    'user-agent': CONFIG.headers.userAgent
  };

  return axios.create({
    baseURL: CONFIG.scoreApiBase,
    timeout: CONFIG.network.requestTimeout,
    headers,
    httpAgent: agent,
    httpsAgent: agent,
    validateStatus: (status) => status >= 200 && status < 500
  });
}

// -----------------------------------------------------------------------------
// HELPERS
// -----------------------------------------------------------------------------
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function formatAxiosError(error) {
  if (error.response) {
    return `status=${error.response.status} data=${JSON.stringify(error.response.data)}`;
  }
  if (error.request) {
    return 'no response received';
  }
  return error.message;
}

async function withRetry(task, label) {
  const maxRetries = CONFIG.network.maxRetries || 1;
  const retryDelay = CONFIG.network.retryDelay || 1000;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await task();
    } catch (error) {
      const message = formatAxiosError(error);
      console.warn(`⚠️  ${label} failed (attempt ${attempt}/${maxRetries}): ${message}`);

      if (attempt === maxRetries) {
        throw error;
      }

      await delay(retryDelay);
    }
  }
}

async function ensureCsvHeader(filePath) {
  const header = 'timestamp,address,privateKey,mnemonic,streak,totalPoints,checkInStatus,proxy\n';
  const exists = await fs.pathExists(filePath);

  if (!exists) {
    await fs.ensureDir(path.dirname(filePath));
    await fs.writeFile(filePath, header);
  }
}

function renderBodyTemplate(template, context) {
  if (!template) return null;
  const asJson = JSON.stringify(template);
  const replaced = asJson
    .replace(/{{address}}/g, context.address)
    .replace(/{{addressLower}}/g, context.address.toLowerCase())
    .replace(/{{referralCode}}/g, CONFIG.referral.code);
  return JSON.parse(replaced);
}

// -----------------------------------------------------------------------------
// API CALLS
// -----------------------------------------------------------------------------
async function fetchProfile(client, address) {
  return withRetry(
    async () => {
      const response = await client.get(`/profile/${address}`);
      if (response.status >= 300) {
        throw new Error(`profile request failed with status ${response.status}`);
      }
      return response.data;
    },
    `[${address}] fetch profile`
  );
}

async function applyReferral(client, address) {
  if (!CONFIG.referral?.apply?.enabled) {
    return null;
  }

  const { endpoint, method = 'POST', bodyTemplate } = CONFIG.referral.apply;
  if (!endpoint) {
    console.warn('⚠️  referral.apply.enabled=true tetapi endpoint kosong.');
    return null;
  }

  const requestConfig = {
    method: method.toUpperCase(),
    url: endpoint,
    data: renderBodyTemplate(bodyTemplate, { address }),
    params: undefined
  };

  if (requestConfig.method === 'GET') {
    requestConfig.params = renderBodyTemplate(bodyTemplate, { address });
    requestConfig.data = undefined;
  }

  return withRetry(
    async () => {
      const response = await client.request(requestConfig);
      if (response.status >= 300) {
        throw new Error(`referral call returned status ${response.status}`);
      }
      return response.data;
    },
    `[${address}] apply referral`
  );
}

async function fetchCheckInStatus(client, address) {
  const walletAddress = address.toLowerCase();
  return withRetry(
    async () => {
      const response = await client.get('/checkin/status/simple', {
        params: { wallet_address: walletAddress }
      });

      if (response.status >= 300) {
        throw new Error(`check-in status failed with status ${response.status}`);
      }

      return response.data;
    },
    `[${address}] get check-in status`
  );
}

async function performCheckIn(client, address) {
  const walletAddress = address.toLowerCase();
  return withRetry(
    async () => {
      const response = await client.post('/checkin/simple', null, {
        params: { wallet_address: walletAddress }
      });

      if (response.status >= 300) {
        throw new Error(`check-in failed with status ${response.status}`);
      }

      return response.data;
    },
    `[${address}] perform check-in`
  );
}

async function fetchPoints(client, address) {
  return withRetry(
    async () => {
      const response = await client.get(`/points/${address}`);
      if (response.status >= 300) {
        throw new Error(`points request failed with status ${response.status}`);
      }
      return response.data;
    },
    `[${address}] fetch points`
  );
}

// -----------------------------------------------------------------------------
// MAIN WORKFLOW
// -----------------------------------------------------------------------------
async function processWallet(index) {
  const wallet = ethers.Wallet.createRandom();
  const address = wallet.address;
  const proxyUrl = selectProxy(index);
  const client = buildScoreClient(proxyUrl);

  if (CONFIG.logging?.verbose) {
    console.log(`\n🚀 Wallet ${index + 1}/${CONFIG.walletsPerRun}`);
    console.log(`   Address : ${address}`);
    console.log(`   Proxy   : ${proxyUrl || 'none'}`);
  }

  const profile = await fetchProfile(client, address);
  if (CONFIG.logging?.verbose) {
    console.log(`   Referral code (self): ${profile?.referral_code || 'unknown'}`);
  }

  let referralResult = null;
  if (CONFIG.referral?.apply?.enabled) {
    try {
      referralResult = await applyReferral(client, address);
      console.log('   Referral response:', referralResult);
    } catch (error) {
      console.warn(`⚠️  Referral request failed for ${address}: ${formatAxiosError(error)}`);
    }
  }

  const statusBefore = await fetchCheckInStatus(client, address);
  if (CONFIG.logging?.verbose) {
    console.log(`   Can check-in: ${statusBefore.canCheckIn}`);
  }

  let checkInResult = null;
  if (statusBefore.canCheckIn) {
    checkInResult = await performCheckIn(client, address);
    console.log(`   ✅ Check-in success: +${checkInResult.pointsAwarded} points`);
  } else {
    console.log('   ℹ️  Already checked-in or not eligible.');
  }

  const statusAfter = await fetchCheckInStatus(client, address);
  const points = await fetchPoints(client, address);

  if (CONFIG.logging?.verbose) {
    console.log(`   Total points: ${statusAfter.totalPoints}`);
    console.log(`   Current streak: ${statusAfter.streak}`);
  }

  await ensureCsvHeader(WALLET_CSV_PATH);

  const mnemonic = wallet.mnemonic?.phrase || '';
  const csvRow = [
    new Date().toISOString(),
    address,
    wallet.privateKey,
    mnemonic,
    statusAfter.streak,
    statusAfter.totalPoints,
    checkInResult ? checkInResult.message || 'success' : (statusBefore.canCheckIn ? 'failed' : 'already-checked'),
    proxyUrl || ''
  ].join(',') + '\n';

  await fs.appendFile(WALLET_CSV_PATH, csvRow);

  return {
    address,
    privateKey: wallet.privateKey,
    mnemonic,
    profile,
    referralResult,
    statusBefore,
    statusAfter,
    points,
    proxy: proxyUrl
  };
}

async function main() {
  console.log('=== Sova Prime Daily Check-in Bot ===');
  console.log(`Referral code : ${CONFIG.referral.code}`);
  console.log(`Wallets per run: ${CONFIG.walletsPerRun}`);

  const results = [];

  for (let i = 0; i < CONFIG.walletsPerRun; i++) {
    try {
      const result = await processWallet(i);
      results.push(result);
    } catch (error) {
      console.error(`❌ Wallet ${i + 1} failed:`, formatAxiosError(error));
    }
  }

  console.log('\n=== Run complete ===');
  console.log(`Successful wallets: ${results.length}/${CONFIG.walletsPerRun}`);
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
