'use strict';

const axios = require('axios');
const cheerio = require('cheerio');
const { parsePriceCents } = require('./normalizer');
const lokaalMakelaars = require('./makelaars.json');

const WEBHOOK_URL = process.env.WEBHOOK_URL;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;

if (!WEBHOOK_URL || !WEBHOOK_SECRET) {
  console.error('WEBHOOK_URL en WEBHOOK_SECRET zijn verplicht');
  process.exit(1);
}

function parseUrl123Wonen(href) {
  const match = href.match(/^\/huur\/([^/]+)\/([^/]+)\/(.+)$/);
  if (!match) return null;
  const stad = decodeURIComponent(match[1]).replace(/\+/g, ' ');
  const type = decodeURIComponent(match[2]).replace(/\+/g, ' ').replace(/-/g, ' ');
  const straatSlug = match[3].replace(/-\d+-\d+$/, '');
  const straat = decodeURIComponent(straatSlug).replace(/\+/g, ' ').replace(/-/g, ' ');
  return { stad: stad.toLowerCase(), type, straat };
}

async function scrapeMakelaar(makelaar) {
  const woningen = [];
  const gezienUrls = new Set();
  const maxPaginas = makelaar.max_paginas || 1;

  for (let pagina = 1; pagina <= maxPaginas; pagina++) {
    let url;
    if (pagina === 1) {
      url = makelaar.aanbod_url || makelaar.url;
    } else if (makelaar.pagina_patroon) {
      url = makelaar.pagina_patroon.replace('{pagina}', pagina);
    } else {
      break;
    }

    console.log(`  Pagina ${pagina}: ${url}`);

    let res;
    try {
      res = await axios.get(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept-Language': 'nl-NL,nl;q=0.9',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        },
        timeout: 20000
      });
    } catch (err) {
      console.error(`  Pagina ${pagina} mislukt: ${err.message}`);
      break;
    }

    const $ = cheerio.load(res.data);
    const sel = makelaar.selectors || {};
    const lijstSelector = sel.lijst || 'a[href]';
    const gevondenOpPagina = new Set();

    $(lijstSelector).each((i, el) => {
      try {
        let href = $(el).attr('href') || '';
        if (!href) return;

        if (!href.startsWith('http')) {
          const base = new URL(makelaar.aanbod_url || makelaar.url);
          href = href.startsWith('/') ? `${base.origin}${href}` : `${base.origin}/${href}`;
        }

        if (gezienUrls.has(href)) return;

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
          } catch (e) {}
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
      } catch (e) {}
    });

    console.log(`  Pagina ${pagina}: ${gevondenOpPagina.size} woningen`);
    if (gevondenOpPagina.size === 0) { console.log('  Geen woningen op deze pagina, stoppen'); break; }
    if (pagina < maxPaginas) await new Promise(r => setTimeout(r, 1500));
  }

  console.log(`  ${makelaar.naam}: totaal ${woningen.length} unieke woningen`);
  return woningen;
}

async function stuurNaarWebhook(makelaar, woningen) {
  const BATCH = 100;
  let nieuwTotaal = 0;
  let meldingen = 0;

  for (let i = 0; i < woningen.length; i += BATCH) {
    const batch = woningen.slice(i, i + BATCH);
    try {
      const payload = { woningen: batch };
      if (makelaar.makelaar_id) payload.makelaar_id = makelaar.makelaar_id;

      const res = await axios.post(WEBHOOK_URL, payload, {
        headers: { 'Content-Type': 'application/json', 'x-webhook-secret': WEBHOOK_SECRET },
        timeout: 30000
      });

      const data = res.data || {};
      nieuwTotaal += data.nieuw || data.properties_created || 0;
      meldingen += data.meldingen || data.notifications_sent || 0;
      console.log(`  Batch ${Math.floor(i / BATCH) + 1}: nieuw=${data.nieuw ?? data.properties_created ?? '?'}, meldingen=${data.meldingen ?? data.notifications_sent ?? '?'}`);
    } catch (err) {
      const status = err.response?.status;
      const body = JSON.stringify(err.response?.data || {});
      console.error(`  Webhook fout batch ${Math.floor(i / BATCH) + 1}: HTTP ${status} — ${body || err.message}`);
    }
    if (i + BATCH < woningen.length) await new Promise(r => setTimeout(r, 1000));
  }

  return { nieuwTotaal, meldingen };
}

async function main() {
  console.log(`\n=== Huurwoningen.in scraper gestart: ${new Date().toISOString()} ===\n`);

  const makelaars = lokaalMakelaars.filter(m => m.actief !== false);
  if (makelaars.length === 0) { console.log('Geen actieve makelaars in makelaars.json. Klaar.'); return; }

  let totaalNieuw = 0;
  let totaalMeldingen = 0;

  for (const makelaar of makelaars) {
    console.log(`\nScrapen: ${makelaar.naam}`);
    const woningen = await scrapeMakelaar(makelaar);
    if (woningen.length > 0) {
      const { nieuwTotaal, meldingen } = await stuurNaarWebhook(makelaar, woningen);
      totaalNieuw += nieuwTotaal;
      totaalMeldingen += meldingen;
    }
    await new Promise(r => setTimeout(r, 3000));
  }

  console.log(`\n=== Klaar: ${totaalNieuw} nieuwe woningen, ${totaalMeldingen} meldingen verstuurd ===`);
  console.log(`Eindtijd: ${new Date().toISOString()}\n`);
}

main().catch(err => { console.error('Onverwachte fout:', err); process.exit(1); });
