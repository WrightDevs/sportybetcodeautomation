'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const envFile = path.join(ROOT, '.env');

if (fs.existsSync(envFile)) {
  for (const rawLine of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (m) process.env[m[1]] ??= m[2].trim().replace(/^['"]|['"]$/g, '');
  }
}

const E = (k, d) => process.env[k] ?? d;
const N = (k, d) => Number(E(k, d));
const list = (k, d) => E(k, d).split(',').map(s => s.trim()).filter(Boolean);

const CFG = {
  REGION: E('REGION', 'gh').toLowerCase(),
  LIVE_ENDPOINT: E('LIVE_ENDPOINT', 'inplayEvents'),
  SPORTS: list('SPORTS', 'sr:sport:1'),
  SURE_ONLY: E('SURE_ONLY', 'true') === 'true',
  VIRTUAL_WINDOW_MIN: N('VIRTUAL_WINDOW_MIN', 25),
  VIRTUAL_LEAGUE_CAP: N('VIRTUAL_LEAGUE_CAP', 40),
  MIN_ODDS: N('MIN_ODDS', 1.05),
  MAX_ODDS: N('MAX_ODDS', 1.25),
  TARGET: N('TARGET', 150),
  TARGET_ODDS: N('TARGET_ODDS', 0),
  LEGS_PER_CODE: Math.min(50, N('LEGS_PER_CODE', 50)),
  MAX_CODES: N('MAX_CODES', 4),
  GAP_MS: N('GAP_MS', 90000),
  LEAGUE_CAP: N('LEAGUE_CAP', 6),
  USE_LLM: E('USE_LLM', 'true') === 'true',
  LLM_URL: E('LLM_URL', 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'),
  LLM_MODEL: E('LLM_MODEL', 'gemini-3.8-flash'),
  LLM_KEY: E('LLM_KEY', ''),
  TG_TOKEN: E('TG_TOKEN', ''),
  TG_CHAT: E('TG_CHAT', ''),
  TG_CLIENT_ID: E('TELEGRAM_CLIENT_ID', E('TG_CLIENT_ID', (E('TG_TOKEN', '').split(':')[0] || '9139530188'))),
  TG_CLIENT_SECRET: E('TELEGRAM_CLIENT_SECRET', E('TG_CLIENT_SECRET', '')),
  OUT_DIR: path.join(ROOT, 'codes'),

  // VIP Subscription & Billing (1,000 Naira VIP Access)
  ADMIN_ID: E('ADMIN_ID', '6916043986'),
  ADMIN_IDS: E('ADMIN_IDS', '6916043986,5436260273').split(',').map(s => s.trim()).filter(Boolean),
  SUB_PRICE: N('SUB_PRICE', 1000),
  SUB_DAYS: N('SUB_DAYS', 7),
  WEBHOOK_PORT: N('PORT', N('WEBHOOK_PORT', 3000)),
  // RESIV payments (bank transfer). Secrets come ONLY from the environment; never hard-code them.
  RESIV_SECRET_KEY: E('RESIV_SECRET_KEY', ''),
  RESIV_WEBHOOK_SECRET: E('RESIV_WEBHOOK_SECRET', ''),
  RESIV_RETURN_SECRET: E('RESIV_RETURN_SECRET', ''),
  RESIV_RETURN_URL: E('RESIV_RETURN_URL', ''),
  RESIV_API_URL: E('RESIV_API_URL', 'https://api.resiv.cc/api/v1'),
  BANK_NAME: E('BANK_NAME', 'OPay'),
  ACCOUNT_NUMBER: E('ACCOUNT_NUMBER', ''),
  ACCOUNT_NAME: E('ACCOUNT_NAME', ''),

  // 5DollarFootballAPI (Third-party statistics verification)
  FOOTBALL_API_KEY: E('FOOTBALL_API_KEY', ''),
  FOOTBALL_API_BASE: E('FOOTBALL_API_BASE', 'https://api.5dollarfootballapi.com/v1'),
  FOOTBALL_API_CACHE_TTL_MS: N('FOOTBALL_API_CACHE_TTL_MS', 3 * 60 * 60 * 1000), // 3 hours
  FOOTBALL_API_TIMEOUT_MS: N('FOOTBALL_API_TIMEOUT_MS', 15000),

  // MongoDB Atlas Database Connection (Zero data loss across deploys)
  MONGODB_URI: E('MONGODB_URI', E('MONGO_URL', E('DATABASE_URL', 'mongodb+srv://giftjacksun_db_user:RWSadh1hEdJrJBgX@cluster0.2rcvw7a.mongodb.net/app'))),
  MONGO_DB_NAME: E('MONGO_DB_NAME', 'app')
};

CFG.VIRTUAL = CFG.SPORTS.some(s => s !== 'sr:sport:1');

module.exports = { CFG, ROOT };
