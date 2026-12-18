"use strict";

require('dotenv').config();
const express = require("express");
const compression = require("compression");
const { createServer } = require('http');
const path = require('path');
const { z } = require("zod");

const db = require("./db");
const { themeList, themeGroups, getThemeGroups, getCountImage } = require("./utils/themify");
const { cors, ZodValid } = require("./utils/middleware");
const { randomArray, logger } = require("./utils");
const { createStatistics } = require('./utils/statistics');
const { setupFrontend } = require('./utils/frontend');

// Server-side short cache timer (default: 300 seconds / 5 minutes).
// Set COUNTER_CACHE_SECONDS in .env or Render Environment Variables to customize.
const parsedCacheSeconds = Number(process.env.COUNTER_CACHE_SECONDS ?? 300);
const COUNTER_CACHE_MS = Number.isFinite(parsedCacheSeconds) && parsedCacheSeconds > 0
  ? parsedCacheSeconds * 1000
  : 0;

const counterCache = new Map();
const lastKnownCounts = new Map();

function getCachedCount(key) {
  if (COUNTER_CACHE_MS <= 0) return null;
  const entry = counterCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    counterCache.delete(key);
    return null;
  }
  return entry.num;
}

function setCachedCount(key, num) {
  if (lastKnownCounts.size >= 10000 && !lastKnownCounts.has(key)) {
    const oldestKey = lastKnownCounts.keys().next().value;
    if (oldestKey !== undefined) lastKnownCounts.delete(oldestKey);
  }
  lastKnownCounts.set(key, num);

  if (COUNTER_CACHE_MS <= 0) return;
  if (counterCache.size >= 10000) {
    const now = Date.now();
    for (const [k, v] of counterCache) {
      if (now >= v.expiresAt) counterCache.delete(k);
    }
    if (counterCache.size >= 10000) {
      const oldestKey = counterCache.keys().next().value;
      if (oldestKey !== undefined) counterCache.delete(oldestKey);
    }
  }
  counterCache.set(key, { num, expiresAt: Date.now() + COUNTER_CACHE_MS });
}

// Bot / crawler / previewer detection (does NOT block empty Referer or empty Accept-Language,
// because osu!'s image proxy omits those headers).
const BOT_UA_REGEX = /(bot|crawler|spider|slurp|mediapartners|headless|phantomjs|selenium|playwright|puppeteer|lighthouse|pagespeed|uptimerobot|pingdom|statuscake|datadog|newrelic|curl\/|wget\/|python-requests|python-urllib|aiohttp|httpx|scrapy|discordbot|twitterbot|facebookexternalhit|slackbot|telegrambot|whatsapp|linkedinbot|embedly|vkshare|w3c_validator)/i;

function isBotRequest(req) {
  if (req.method === 'HEAD') return true;
  const ua = req.get('User-Agent') || '';
  return BOT_UA_REGEX.test(ua);
}

// osu! API v2 integration
let osuToken = null;
let osuTokenExpiry = 0;

async function getOsuStat(username, stat = 'follower_count', mode = 'osu') {
  const clientId = process.env.OSU_CLIENT_ID;
  const clientSecret = process.env.OSU_CLIENT_SECRET;
  if (!clientId || !clientSecret) return 0;

  // 1. Get or refresh Client Credentials token
  if (!osuToken || Date.now() >= osuTokenExpiry) {
    const tokenRes = await fetch('https://osu.ppy.sh/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_id: Number(clientId),
        client_secret: clientSecret,
        grant_type: 'client_credentials',
        scope: 'public',
      }),
    });
    if (!tokenRes.ok) {
      throw new Error(`osu! OAuth failed with status ${tokenRes.status}`);
    }
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token || !Number.isFinite(tokenData.expires_in)) {
      throw new Error('Invalid osu! OAuth token response');
    }
    osuToken = tokenData.access_token;
    osuTokenExpiry = Date.now() + Math.max(0, tokenData.expires_in - 60) * 1000;
  }

  // 2. Fetch user profile JSON from osu! API v2
  const userRes = await fetch(
    `https://osu.ppy.sh/api/v2/users/${encodeURIComponent(username)}/${encodeURIComponent(mode)}`,
    {
      headers: { Authorization: `Bearer ${osuToken}`, Accept: 'application/json' },
    }
  );
  if (!userRes.ok) {
    if (userRes.status === 404) return 0;
    throw new Error(`osu! API failed with status ${userRes.status}`);
  }
  const user = await userRes.json();

  // Supported stats: 'follower_count', 'play_count', 'pp', 'global_rank', 'level'
  if (stat === 'follower_count') return user.follower_count ?? 0;
  if (stat === 'play_count') return user.statistics?.play_count ?? 0;
  if (stat === 'pp') return Math.round(user.statistics?.pp ?? 0);
  if (stat === 'global_rank') return user.statistics?.global_rank ?? 0;
  if (stat === 'level') return user.statistics?.level?.current ?? 0;
  return 0;
}

const app = express();
const listener = createServer(app);
const frontend = express.Router();
const statistics = createStatistics(db, logger);
const asyncRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res)).catch(next);
const nameParams = z.object({ name: z.string().min(1).max(32) });

function collectStatistics(req, res, next) {
  res.once('finish', () => {
    if (res.statusCode >= 200 && res.statusCode < 300 && res.locals.counted) {
      statistics.record(req.params.name, req.get('Referer'), process.env.APP_SITE || `${req.protocol}://${req.get('host')}`, Date.now(), {
        country: req.get('CF-IPCountry'),
        language: req.get('Accept-Language')
      });
    }
  });
  next();
}

app.use(compression());
app.use(cors());
app.use(frontend);
app.use(express.static(path.join(__dirname, 'assets')));
app.set("view engine", "pug");

// Tell search engine crawlers not to hit counter endpoints
app.get('/robots.txt', (req, res) => {
  res.type('text/plain');
  res.send("User-agent: *\nDisallow: /@\nDisallow: /get/\nDisallow: /record/\nDisallow: /view/\n");
});

app.get(['/', '/rank'], (req, res) => {
  const page = req.path === '/rank' ? 'rank' : 'home';
  const site = process.env.APP_SITE || `${req.protocol}://${req.get('host')}`;
  const ga_id = process.env.GA_ID || null;
  const themes = Object.keys(themeList).map((name) => ({ name, groups: getThemeGroups(name) }));

  res.render(page, {
    site,
    ga_id,
    themeCount: themes.length,
    page,
    globalData: JSON.stringify({ site, page, groups: themeGroups, themes }).replace(/</g, '\\u003c'),
  });
});

// Counter detail page; renders client side from /api/stats/series/:name
app.get('/view/@:name', ZodValid({ params: nameParams }), (req, res) => {
  const name = req.params.name;
  const site = process.env.APP_SITE || `${req.protocol}://${req.get('host')}`;

  res.render('view', {
    site,
    ga_id: process.env.GA_ID || null,
    themeCount: Object.keys(themeList).length,
    page: 'view',
    name,
    globalData: JSON.stringify({
      site,
      page: 'view',
      name,
      groups: themeGroups,
      themes: Object.keys(themeList).map((theme) => ({ name: theme, groups: getThemeGroups(theme) }))
    }).replace(/</g, '\\u003c'),
  });
});

app.get('/api/stats/series/:name', ZodValid({ params: nameParams }), asyncRoute(async (req, res) => {
  res.set('cache-control', 'no-store');
  res.json(await statistics.series(req.params.name));
}));

// get the image
app.get(["/@:name", "/get/@:name"],
  ZodValid({
    params: nameParams,
    query: z.object({
      theme: z.string().default("moebooru"),
      padding: z.coerce.number().int().min(0).max(16).default(7),
      offset: z.coerce.number().min(-500).max(500).default(0),
      align: z.enum(["top", "center", "bottom"]).default("top"),
      scale: z.coerce.number().min(0.1).max(2).default(1),
      pixelated: z.enum(["0", "1"]).default("1"),
      darkmode: z.enum(["0", "1", "auto"]).default("auto"),
      stat: z.enum(["follower_count", "play_count", "pp", "global_rank", "level"]).default("follower_count"),
      mode: z.enum(["osu", "taiko", "fruits", "mania"]).default("osu"),

      // Unusual Options
      num: z.coerce.number().int().min(0).max(1e15).default(0),
      prefix: z.coerce.number().int().min(-1).max(999999).default(-1)
    })
  }),
  collectStatistics,
  asyncRoute(async (req, res) => {
    const { name } = req.params;
    let { theme = "moebooru", num = 0, stat = "follower_count", mode = "osu", ...rest } = req.query;

    // This helps with GitHub's image cache
    res.set({
      "content-type": "image/svg+xml",
      "cache-control": "max-age=0, no-cache, no-store, must-revalidate",
    });

    if (name === "demo") {
      res.set("cache-control", "max-age=31536000");
    }

    if (theme === "random") {
      theme = randomArray(Object.keys(themeList));
    }

    const isOsu = name.startsWith('osu-');
    const isTrackable = name !== 'demo' && Number(num) === 0;
    const isBot = isBotRequest(req);
    const cacheKey = isOsu ? `${name}:${stat}:${mode}` : name;

    let data;
    let fromCache = false;

    if (isTrackable) {
      if (isBot) {
        const safeNum = getCachedCount(cacheKey) ?? lastKnownCounts.get(cacheKey) ?? 0;
        data = { name, num: safeNum };
        fromCache = true;
      } else {
        const cachedNum = getCachedCount(cacheKey);
        if (cachedNum !== null) {
          data = { name, num: cachedNum };
          fromCache = true;
        }
      }
    }

    if (!data) {
      data = await statistics.getCounter(String(name), Number(num));

      if (isOsu) {
        const osuUsername = name.slice(4);
        data.num = await getOsuStat(osuUsername, stat, mode);
      }

      if (isTrackable) {
        setCachedCount(cacheKey, data.num);
      }
    }

    // Send the generated SVG as the result
    const renderSvg = getCountImage({
      count: data.num,
      theme,
      ...rest
    });

    res.locals.counted = isTrackable && !fromCache && !isBot;
    res.send(renderSvg);

    // logger.info(
    //   `[counter] name=${name} num=${data.num} counted=${res.locals.counted} fromCache=${fromCache} isBot=${isBot} method=${req.method}`,
    //   `ip=${req.headers['x-forwarded-for'] || req.socket?.remoteAddress || null}`,
    //   `country=${req.get('CF-IPCountry') || null}`,
    //   `lang=${req.get('Accept-Language') || null}`,
    //   `ref=${req.get('Referer') || null}`,
    //   `ua=${req.get('User-Agent') || null}`
    // );

    console.log(
      `[counter] name=${name} num=${data.num} counted=${res.locals.counted} fromCache=${fromCache} isBot=${isBot} method=${req.method} ` +
      `ip=${req.headers['x-forwarded-for'] || req.socket?.remoteAddress || null} ` +
      `country=${req.get('CF-IPCountry') || null} ` +
      `lang=${req.get('Accept-Language') || null} ` +
      `ref=${req.get('Referer') || null} ` +
      `ua=${req.get('User-Agent') || null}`
    );
  })
);

// JSON record
app.get("/record/@:name", ZodValid({ params: nameParams }), collectStatistics, asyncRoute(async (req, res) => {
  const { name } = req.params;
  const isTrackable = name !== 'demo';
  const isBot = isBotRequest(req);

  let data;
  let fromCache = false;

  if (isTrackable) {
    if (isBot) {
      const safeNum = getCachedCount(name) ?? lastKnownCounts.get(name) ?? 0;
      data = { name, num: safeNum };
      fromCache = true;
    } else {
      const cachedNum = getCachedCount(name);
      if (cachedNum !== null) {
        data = { name, num: cachedNum };
        fromCache = true;
      }
    }
  }

  if (!data) {
    data = await statistics.getCounter(name);
    if (isTrackable) {
      setCachedCount(name, data.num);
    }
  }

  res.locals.counted = isTrackable && !fromCache && !isBot;
  res.json(data);

  console.log(
    `[record] name=${name} num=${data.num} counted=${res.locals.counted} fromCache=${fromCache} isBot=${isBot} method=${req.method}`,
    `ip=${req.headers['x-forwarded-for'] || req.socket?.remoteAddress || null}`,
    `country=${req.get('CF-IPCountry') || null}`,
    `lang=${req.get('Accept-Language') || null}`,
    `ref=${req.get('Referer') || null}`,
    `ua=${req.get('User-Agent') || null}`
  );
}));

app.get('/api/rank', ZodValid({ query: z.object({ sort: z.enum(['rpm', 'total', '24h']).default('rpm') }) }), asyncRoute(async (req, res) => {
  res.set('cache-control', 'no-store');
  res.json(await statistics.rank(req.query.sort));
}));

app.get('/api/stats/summary', asyncRoute(async (req, res) => {
  res.set('cache-control', 'no-store');
  res.json(await statistics.summary());
}));

app.get('/api/stats/traffic', ZodValid({ query: z.object({
  granularity: z.enum(['minute', 'hour']).default('minute'),
  range: z.enum(['24h', '7d']).default('24h')
}).refine(query => query.granularity === 'hour' || query.range === '24h', { message: 'Minute data supports the 24h range.' }) }), asyncRoute(async (req, res) => {
  res.set('cache-control', 'no-store');
  res.json(await statistics.traffic(req.query.granularity, req.query.range));
}));

app.get("/heart-beat", (req, res) => {
  res.set("cache-control", "max-age=0, no-cache, no-store, must-revalidate");
  res.send("alive");
  logger.debug("heart-beat");
});

app.use((error, req, res, next) => {
  logger.error('Request failed:', error);
  if (res.headersSent) return next(error);
  res.status(503).json({ message: 'The service is temporarily unavailable. Please try again.' });
});

let vite;
setupFrontend(app, frontend, listener).then(viteServer => {
  vite = viteServer;
  return statistics.init();
}).then(() => {
  listener.listen(process.env.APP_PORT || 3000, () => {
    logger.info('Your app is listening on port ' + listener.address().port);
  });
  listener.once('error', async error => {
    logger.error('Server startup failed:', error);
    process.exitCode = 1;
    await vite?.close();
    await statistics.close();
  });
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      await vite?.close();
      await new Promise(resolve => listener.close(resolve));
      await statistics.close();
    } catch (error) {
      logger.error('Shutdown failed:', error);
      process.exitCode = 1;
      await db.close();
    }
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}).catch(async error => {
  logger.error('Service initialization failed:', error);
  process.exitCode = 1;
  await vite?.close();
  await db.close();
});
