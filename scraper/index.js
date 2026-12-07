'use strict';

const axios = require('axios');
const cheerio = require('cheerio');
const { parsePriceCents } = require('./normalizer');
const lokaalMakelaars = require('./makelaars.json');
const fs = require('fs');

const WEBHOOK_URL = process.env.WEBHOOK_URL;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const PROXY_URL = process.env.PROXY_URL || null;   // optioneel: rotating proxy
const DEBUG = process.env.DEBUG === 'true';
const GITHUB_STEP_SUMMARY = process.env.GITHUB_STEP_SUMMARY || null;

if (!WEBHOOK_URL || !WEBHOOK_SECRET) {
  console.error('WEBHOOK_URL en WEBHOOK_SECRET zijn verplicht');
  process.exit(1);
}

// --- Proxy configuratie ---
let axiosConfig = {};
if (PROXY_URL) {
  try {
    const u = new URL(PROXY_URL);
    axiosConfig.proxy = {
      protocol: u.protocol.replace(':', ''),
      host: u.hostname,
      port: parseInt(u.port, 10),
    };
    if (u.username) {
      axiosConfig.proxy.auth = { username: u.username, password: u.password };
    }
    console.log(`[PROXY] Rotating proxy actief: ${u.protocol}//${u.hostname}:${u.port}`);
  } catch (e) {
    console.error(`[PROXY] Ongeldige PROXY_URL: ${e.message} — zonder proxy doorgaan`);
  }
} else {
  console.log('[PROXY] Geen proxy ingesteld, directe verbinding');
}

// --- Logging helpers ---
const runStats = [];   // wordt gebruikt voor GitHub Job Summary

function logInfo(msg)  { console.log(`[INFO]  ${msg}`); }
function logWarn(msg)  { console.log(`[WARN]  ${msg}`); }
function logError(msg) { console.error(`[ERROR] ${msg}`); }
function logDebug(msg) { if (DEBUG) console.log(`[DEBUG] ${msg}`); }

// --- URL parsing voor 123Wonen ---
function parseUrl123Wonen(href) {
  const match = href.match(/^\/huur\/([^/]+)\/([^/]+)\/(.+)$/);
  if (!match) return null;
  const stad = decodeURIComponent(match[1]).replace(/\+/g, ' ');
  const type = decodeURIComponent(match[2]).replace(/\+/g, ' ').replace(/-/g, ' ');
  const straatSlug = match[3].replace(/-\d+-\d+$/, '');
  const straat = decodeURIComponent(straatSlug).replace(/\+/g, ' ').replace(/-/g, ' ');
  return { stad: stad.toLowerCase(), type, straat };
}

// --- Interhouse: WordPress AJAX POST ---
async function scrapeAjaxPost(makelaar) {
  const woningen = [];
  const gezienUrls = new Set();
  const maxPaginas = makelaar.max_paginas || 1;
  const stats = {
    naam: makelaar.naam,
    makelaar_id: makelaar.makelaar_id,
    paginasGeprobeerd: 0,
    paginasGelukt: 0,
    gevonden: 0,
    dubbelen: 0,
    nieuw: 0,
    meldingen: 0,
    webhookFouten: 0,
    fouten: [],
  };

  for (let pagina = 1; pagina <= maxPaginas; pagina++) {
    const query = (makelaar.ajax_query_patroon || '?paging={pagina}').replace('{pagina}', pagina);
    const postBody = `action=${encodeURIComponent(makelaar.ajax_action)}&query=${encodeURIComponent(query)}`;

    stats.paginasGeprobeerd++;
    logInfo(`${makelaar.naam} — AJAX pagina ${pagina}: ${makelaar.ajax_url}`);

    let res;
    try {
      res = await axios.post(makelaar.ajax_url, postBody, {
        ...axiosConfig,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'text/html,*/*',
          'Referer': 'https://interhouse.nl/aanbod/',
          'Origin': 'https://interhouse.nl',
          'X-Requested-With': 'XMLHttpRequest',
        },
        timeout: 20000,
      });
      stats.paginasGelukt++;
    } catch (err) {
      const status = err.response?.status;
      const msg = status ? `HTTP ${status}` : err.message;
      logError(`${makelaar.naam} — AJAX pagina ${pagina} mislukt: ${msg}`);
      stats.fouten.push(`Pagina ${pagina}: ${msg}`);
      break;
    }

    const $ = cheerio.load(res.data);
    const sel = makelaar.selectors || {};
    const lijstSelector = sel.lijst || 'a[href]';
    const gevondenOpPagina = new Set();
    const dubbelen = new Set();

    $(lijstSelector).each((i, el) => {
      try {
        let href = $(el).attr('href') || '';
        if (!href) return;
        if (!href.startsWith('http')) {
          href = `https://interhouse.nl${href}`;
        }
        if (gezienUrls.has(href)) { dubbelen.add(href); return; }

        let huurprijs_cents = null;
        if (sel.huurprijs) {
          const prijsTekst = $(el).find(sel.huurprijs).first().text().trim();
          if (prijsTekst) huurprijs_cents = parsePriceCents(prijsTekst);
        }

        const afbeelding = $(el).find('img[src]').first().attr('src') || null;

        // Stad extraheren uit Interhouse URL: /vastgoed/huur/{stad}/{straat}/
        let stad = 'onbekend';
        const stadMatch = href.match(/\/vastgoed\/huur\/([^/]+)\//);
        if (stadMatch && stadMatch[1]) {
          stad = decodeURIComponent(stadMatch[1]).replace(/-/g, ' ').toLowerCase();
        }

        const woning = { externe_url: href, stad };
        if (huurprijs_cents) woning.prijs = Math.round(huurprijs_cents / 100);
        if (afbeelding && afbeelding.startsWith('http')) woning.afbeelding = afbeelding;

        gevondenOpPagina.add(href);
        gezienUrls.add(href);
        woningen.push(woning);
      } catch (e) {
        logWarn(`${makelaar.naam} — fout bij verwerken element: ${e.message}`);
      }
    });

    const aantalOpPagina = gevondenOpPagina.size;
    stats.gevonden += aantalOpPagina;
    stats.dubbelen += dubbelen.size;

    logInfo(`${makelaar.naam} — AJAX pagina ${pagina}: ${aantalOpPagina} woningen gevonden`);

    if (DEBUG) {
      logDebug(`${makelaar.naam} — HTML snippet (eerste 1000 tekens):\n${(res.data || '').substring(0, 1000)}`);
    }

    if (aantalOpPagina === 0) {
      logInfo(`${makelaar.naam} — geen woningen op AJAX pagina ${pagina}, stoppen`);
      break;
    }

    if (pagina < maxPaginas) await new Promise(r => setTimeout(r, 1500));
  }

  logInfo(`${makelaar.naam} — totaal ${woningen.length} unieke woningen`);
  return { woningen, stats };
}

// --- Domica: JSON REST API ---
async function scrapeDomicaApi(makelaar) {
  const woningen = [];
  const gezienUrls = new Set();
  const stats = {
    naam: makelaar.naam,
    makelaar_id: makelaar.makelaar_id,
    paginasGeprobeerd: 0,
    paginasGelukt: 0,
    gevonden: 0,
    dubbelen: 0,
    nieuw: 0,
    meldingen: 0,
    webhookFouten: 0,
    fouten: [],
  };

  const DOMICA_QUERY = "(filters:!((field:division,operator:eq,value:property),(field:tmp_label,operator:NIN,value:!('*')),(field:tmp_forrent,operator:EQ,value:'1'),(field:tmp_city,operator:NE,value:'*'),(field:tmp_streetAddress,operator:NE,value:'*'),(field:tmp_property_type_1,operator:NE,value:'*'),(field:tmp_num_bedrooms,operator:GTE,value:'0'),(field:tmp_interior,operator:NE,value:'*'),(field:tmp_surface,operator:GTE,value:'0'),(field:tmp_price,operator:GTE,value:'0'),(field:tmp_price,operator:GTE,value:'0'),(field:po-api,operator:NE,value:'*')))";
  const PAGE_SIZE = 100;
  const MAX_PAGES = 10;

  function slugify(str) {
    return (str || '').toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
  }

  for (let pageNumber = 0; pageNumber < MAX_PAGES; pageNumber++) {
    const params = new URLSearchParams({
      pageSize: PAGE_SIZE,
      pageNumber: pageNumber,
      query: DOMICA_QUERY,
      language: 'DUTCH',
    });
    const url = `${makelaar.api_base}?${params.toString()}`;

    stats.paginasGeprobeerd++;
    logInfo(`${makelaar.naam} — API pagina ${pageNumber}: ${makelaar.api_base}`);

    let res;
    try {
      res = await axios.get(url, {
        ...axiosConfig,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'application/json',
          'Referer': 'https://www.domica.nl/',
        },
        timeout: 20000,
      });
      stats.paginasGelukt++;
    } catch (err) {
      const status = err.response?.status;
      const msg = status ? `HTTP ${status}` : err.message;
      logError(`${makelaar.naam} — API pagina ${pageNumber} mislukt: ${msg}`);
      stats.fouten.push(`API pagina ${pageNumber}: ${msg}`);
      break;
    }

    const data = res.data;
    const items = Array.isArray(data?.values) ? data.values : [];
    logInfo(`${makelaar.naam} — API pagina ${pageNumber}: ${items.length} items ontvangen`);

    if (items.length === 0) {
      logInfo(`${makelaar.naam} — geen items meer, stoppen`);
      break;
    }

    let aantalOpPagina = 0;
    for (const item of items) {
      try {
        const d = item.data || item;
        const id = d.id || d.tmp_id;
        if (!id) continue;

        const city = slugify(d.locality?.city || d.tmp_city || '');
        const street = slugify(d.locality?.street || d.tmp_streetAddress || '');
        const slug = [city, street, id].filter(Boolean).join('-');
        const href = `https://www.domica.nl/woning/${slug}`;

        if (gezienUrls.has(href)) { stats.dubbelen++; continue; }
        gezienUrls.add(href);

        const stad = (d.locality?.city || d.tmp_city || 'onbekend').toLowerCase();
        const prijs = d.price || d.tmp_price || null;
        const foto = d.photo_big || (d.photos_big && d.photos_big[0]?.url) || null;

        const woning = { externe_url: href, stad };
        if (prijs) woning.prijs = Math.round(prijs);
        if (foto) woning.afbeelding = foto;
        if (d.locality?.street) woning.titel = d.locality.street;
        if (d.surface) woning.oppervlakte = d.surface;

        woningen.push(woning);
        aantalOpPagina++;
      } catch (e) {
        logWarn(`${makelaar.naam} — fout bij verwerken item: ${e.message}`);
      }
    }

    stats.gevonden += aantalOpPagina;
    logInfo(`${makelaar.naam} — ${aantalOpPagina} nieuwe woningen verwerkt`);

    // Minder dan een volledige pagina → laatste pagina
    if (items.length < PAGE_SIZE) {
      logInfo(`${makelaar.naam} — laatste pagina bereikt (${items.length} < ${PAGE_SIZE})`);
      break;
    }

    await new Promise(r => setTimeout(r, 1000));
  }

  logInfo(`${makelaar.naam} — totaal ${woningen.length} unieke woningen`);
  return { woningen, stats };
}

// --- Scrape een makelaar ---
async function scrapeMakelaar(makelaar) {
  if (makelaar.methode === 'ajax_post') return scrapeAjaxPost(makelaar);
  if (makelaar.methode === 'domica_api') return scrapeDomicaApi(makelaar);

  const woningen = [];
  const gezienUrls = new Set();
  const maxPaginas = makelaar.max_paginas || 1;
  const stats = {
    naam: makelaar.naam,
    makelaar_id: makelaar.makelaar_id,
    paginasGeprobeerd: 0,
    paginasGelukt: 0,
    gevonden: 0,
    dubbelen: 0,
    nieuw: 0,
    meldingen: 0,
    webhookFouten: 0,
    fouten: [],
  };

  for (let pagina = 1; pagina <= maxPaginas; pagina++) {
    let url;
    if (pagina === 1) {
      url = makelaar.aanbod_url || makelaar.url;
    } else if (makelaar.pagina_patroon) {
      url = makelaar.pagina_patroon.replace('{pagina}', pagina);
    } else {
      break;
    }

    stats.paginasGeprobeerd++;
    logInfo(`${makelaar.naam} — pagina ${pagina}: ${url}`);

    let res;
    try {
      res = await axios.get(url, {
        ...axiosConfig,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept-Language': 'nl-NL,nl;q=0.9',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Referer': 'https://www.google.nl/',
        },
        timeout: 20000,
      });
      stats.paginasGelukt++;
    } catch (err) {
      const status = err.response?.status;
      const msg = status ? `HTTP ${status}` : err.message;
      logError(`${makelaar.naam} — pagina ${pagina} mislukt: ${msg}`);
      stats.fouten.push(`Pagina ${pagina}: ${msg}`);
      break;
    }

    const $ = cheerio.load(res.data);
    const sel = makelaar.selectors || {};
    const lijstSelector = sel.lijst || 'a[href]';
    const gevondenOpPagina = new Set();
    const dubbelen = new Set();

    $(lijstSelector).each((i, el) => {
      try {
        let href = $(el).attr('href') || '';
        if (!href) return;

        if (!href.startsWith('http')) {
          const base = new URL(makelaar.aanbod_url || makelaar.url);
          href = href.startsWith('/') ? `${base.origin}${href}` : `${base.origin}/${href}`;
        }

        if (gezienUrls.has(href)) {
          dubbelen.add(href);
          return;
        }

        if (makelaar.url_extractie) {
          const padMatch = href.match(/\/huur\/([^/]+)\/([^/]+)\/.+-\d+-\d+/);
          if (!padMatch) return;
        }

        let huurprijs_cents = null;
        if (sel.huurprijs) {
          const prijsTekst = $(el).find(sel.huurprijs).first().text().trim();
          if (prijsTekst) huurprijs_cents = parsePriceCents(prijsTekst);
        }

        let stad = makelaar.stad || null;
        let straat = null;
        let type = null;
        if (makelaar.url_extractie) {
          const padDeel = href.replace(/^https?:\/\/[^/]+/, '');
          const parsed = parseUrl123Wonen(padDeel);
          if (parsed) { stad = parsed.stad; straat = parsed.straat; type = parsed.type; }
        }

        if (!stad && makelaar.stad_uit_url_regex) {
          try {
            const stadRegex = new RegExp(makelaar.stad_uit_url_regex);
            const stadMatch = href.match(stadRegex);
            if (stadMatch && stadMatch[1]) {
              stad = decodeURIComponent(stadMatch[1]).replace(/-/g, ' ').toLowerCase();
            }
          } catch (e) {
            logWarn(`${makelaar.naam} — ongeldige stad_uit_url_regex: ${e.message}`);
          }
        }

        stad = stad || 'onbekend';

        const afbeelding = $(el).find('img[src]').first().attr('src') || null;

        const woning = { externe_url: href, stad, provincie: makelaar.provincie || undefined };
        if (straat) woning.titel = straat.replace(/\b\w/g, l => l.toUpperCase());
        if (type) woning.type = type;
        if (huurprijs_cents) woning.prijs = Math.round(huurprijs_cents / 100);
        if (afbeelding && afbeelding.startsWith('http')) woning.afbeelding = afbeelding;

        gevondenOpPagina.add(href);
        gezienUrls.add(href);
        woningen.push(woning);
      } catch (e) {
        logWarn(`${makelaar.naam} — fout bij verwerken element: ${e.message}`);
      }
    });

    const aantalOpPagina = gevondenOpPagina.size;
    stats.gevonden += aantalOpPagina;
    stats.dubbelen += dubbelen.size;

    logInfo(`${makelaar.naam} — pagina ${pagina}: ${aantalOpPagina} woningen gevonden, ${dubbelen.size} al gezien`);

    if (aantalOpPagina === 0) {
      logInfo(`${makelaar.naam} — geen woningen op pagina ${pagina}, stoppen`);
      // Debug: toon snippet van de HTML voor diagnose
      if (DEBUG) {
        const html = res.data?.substring(0, 2000) || '';
        logDebug(`${makelaar.naam} — HTML snippet (eerste 2000 tekens):\n${html}`);
        logDebug(`${makelaar.naam} — Selector gebruikt: "${lijstSelector}"`);
        const totaalLinks = $('a').length;
        logDebug(`${makelaar.naam} — Totaal <a> tags op pagina: ${totaalLinks}`);
      }
      break;
    }

    if (pagina < maxPaginas) await new Promise(r => setTimeout(r, 1500));
  }

  logInfo(`${makelaar.naam} — totaal ${woningen.length} unieke woningen`);
  return { woningen, stats };
}

// --- Stuur naar webhook ---
async function stuurNaarWebhook(makelaar, woningen, stats) {
  const BATCH = 100;

  for (let i = 0; i < woningen.length; i += BATCH) {
    const batch = woningen.slice(i, i + BATCH);
    const batchNr = Math.floor(i / BATCH) + 1;
    try {
      const payload = { woningen: batch };
      if (makelaar.makelaar_id) payload.makelaar_id = makelaar.makelaar_id;

      logInfo(`${makelaar.naam} — webhook batch ${batchNr} (${batch.length} woningen) versturen...`);

      const res = await axios.post(WEBHOOK_URL, payload, {
        headers: { 'Content-Type': 'application/json', 'x-webhook-secret': WEBHOOK_SECRET },
        timeout: 30000,
      });

      const data = res.data || {};
      const nieuw = data.nieuw ?? data.properties_created ?? 0;
      const meldingen = data.meldingen ?? data.notifications_sent ?? 0;
      stats.nieuw += nieuw;
      stats.meldingen += meldingen;

      logInfo(`${makelaar.naam} — batch ${batchNr} OK: nieuw=${nieuw}, meldingen=${meldingen}`);
      logDebug(`${makelaar.naam} — webhook response: ${JSON.stringify(data)}`);
    } catch (err) {
      const status = err.response?.status;
      const body = err.response?.data ? JSON.stringify(err.response.data).substring(0, 300) : err.message;
      const msg = `Webhook batch ${batchNr}: HTTP ${status ?? 'timeout'} — ${body}`;
      logError(`${makelaar.naam} — ${msg}`);
      stats.webhookFouten++;
      stats.fouten.push(msg);
    }
    if (i + BATCH < woningen.length) await new Promise(r => setTimeout(r, 1000));
  }
}

// --- GitHub Job Summary ---
function schrijfJobSummary(runStart, allStats) {
  if (!GITHUB_STEP_SUMMARY) return;

  const duur = Math.round((Date.now() - runStart) / 1000);
  const totaalGevonden = allStats.reduce((s, m) => s + m.gevonden, 0);
  const totaalNieuw = allStats.reduce((s, m) => s + m.nieuw, 0);
  const totaalMeldingen = allStats.reduce((s, m) => s + m.meldingen, 0);
  const totaalFouten = allStats.reduce((s, m) => s + m.fouten.length, 0);

  const proxyLabel = PROXY_URL ? '✅ Proxy actief' : '— Directe verbinding';

  const rijen = allStats.map(m => {
    const status = m.fouten.length > 0
      ? (m.paginasGelukt === 0 ? '🔴 Fout' : '🟡 Deels')
      : '🟢 OK';
    const foutenHtml = m.fouten.length > 0
      ? `<details><summary>${m.fouten.length} fout(en)</summary><pre>${m.fouten.join('\n')}</pre></details>`
      : '';
    return `<tr>
      <td>${status}</td>
      <td><b>${m.naam}</b></td>
      <td align="right">${m.paginasGelukt}/${m.paginasGeprobeerd}</td>
      <td align="right">${m.gevonden}</td>
      <td align="right"><b>${m.nieuw}</b></td>
      <td align="right">${m.meldingen}</td>
      <td>${foutenHtml}</td>
    </tr>`;
  }).join('\n');

  const html = `
## Huurwoningen.in Scraper

| | |
|---|---|
| **Tijdstip** | ${new Date().toISOString()} |
| **Duur** | ${duur}s |
| **Proxy** | ${proxyLabel} |
| **Makelaars** | ${allStats.length} |

### Resultaten per makelaar

<table>
<tr>
  <th>Status</th>
  <th>Makelaar</th>
  <th>Pagina's</th>
  <th>Gevonden</th>
  <th>Nieuw</th>
  <th>Meldingen</th>
  <th>Fouten</th>
</tr>
${rijen}
<tr style="border-top:2px solid #333">
  <td colspan="2"><b>Totaal</b></td>
  <td></td>
  <td align="right"><b>${totaalGevonden}</b></td>
  <td align="right"><b>${totaalNieuw}</b></td>
  <td align="right"><b>${totaalMeldingen}</b></td>
  <td>${totaalFouten > 0 ? `⚠️ ${totaalFouten} fouten` : '✅ Geen fouten'}</td>
</tr>
</table>
`;

  try {
    fs.appendFileSync(GITHUB_STEP_SUMMARY, html + '\n');
    logInfo('GitHub Job Summary geschreven');
  } catch (e) {
    logWarn(`Job Summary schrijven mislukt: ${e.message}`);
  }
}

// --- Main ---
async function main() {
  const runStart = Date.now();
  console.log(`\n=== Huurwoningen.in scraper gestart: ${new Date().toISOString()} ===`);
  console.log(`=== Debug: ${DEBUG ? 'AAN' : 'UIT'} | Proxy: ${PROXY_URL ? 'AAN' : 'UIT'} ===\n`);

  const makelaars = lokaalMakelaars.filter(m => m.actief !== false);
  if (makelaars.length === 0) {
    logWarn('Geen actieve makelaars in makelaars.json. Klaar.');
    return;
  }

  logInfo(`${makelaars.length} actieve makelaars gevonden`);
  const allStats = [];

  for (const makelaar of makelaars) {
    console.log(`\n--- Scrapen: ${makelaar.naam} ---`);
    const { woningen, stats } = await scrapeMakelaar(makelaar);

    if (woningen.length > 0) {
      await stuurNaarWebhook(makelaar, woningen, stats);
    } else {
      logWarn(`${makelaar.naam} — geen woningen gevonden, webhook overgeslagen`);
    }

    allStats.push(stats);
    await new Promise(r => setTimeout(r, 3000));
  }

  const totaalNieuw = allStats.reduce((s, m) => s + m.nieuw, 0);
  const totaalMeldingen = allStats.reduce((s, m) => s + m.meldingen, 0);
  const totaalFouten = allStats.reduce((s, m) => s + m.fouten.length, 0);

  console.log(`\n=== Klaar ===`);
  console.log(`Nieuw: ${totaalNieuw} | Meldingen: ${totaalMeldingen} | Fouten: ${totaalFouten}`);
  console.log(`Eindtijd: ${new Date().toISOString()}\n`);

  // Samenvatting per makelaar in console
  console.log('--- Samenvatting ---');
  for (const s of allStats) {
    const statusIcon = s.fouten.length === 0 ? '✓' : (s.paginasGelukt === 0 ? '✗' : '~');
    console.log(`${statusIcon} ${s.naam.padEnd(30)} gevonden=${s.gevonden} nieuw=${s.nieuw} meldingen=${s.meldingen}${s.fouten.length > 0 ? ` FOUTEN: ${s.fouten.join('; ')}` : ''}`);
  }

  schrijfJobSummary(runStart, allStats);
  await stuurRunSummary(runStart, allStats);
}

// --- Stuur run-samenvatting naar Lovable webhook ---
async function stuurRunSummary(runStart, allStats) {
  const runId = `run-${runStart}`;
  const payload = {
    type: 'run_summary',
    run_id: runId,
    started_at: new Date(runStart).toISOString(),
    finished_at: new Date().toISOString(),
    debug: DEBUG,
    proxy: !!PROXY_URL,
    makelaars: allStats.map(s => ({
      naam: s.naam,
      makelaar_id: s.makelaar_id || null,
      paginas_geprobeerd: s.paginasGeprobeerd,
      paginas_gelukt: s.paginasGelukt,
      gevonden: s.gevonden,
      nieuw: s.nieuw,
      meldingen: s.meldingen,
      webhook_fouten: s.webhookFouten,
      fouten: s.fouten,
    })),
  };

  try {
    logInfo(`Run summary versturen (run_id: ${runId})...`);
    await axios.post(WEBHOOK_URL, payload, {
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': WEBHOOK_SECRET },
      timeout: 15000,
    });
    logInfo('Run summary verstuurd');
  } catch (err) {
    const status = err.response?.status;
    logWarn(`Run summary mislukt: HTTP ${status ?? err.message} — logs alleen in GitHub Actions`);
  }
}

main().catch(err => {
  logError(`Onverwachte fout: ${err.message}`);
  if (DEBUG) console.error(err.stack);
  process.exit(1);
});
