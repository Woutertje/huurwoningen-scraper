'use strict';

const axios = require('axios');
const cheerio = require('cheerio');
const { normalizeProperty } = require('./normalizer');
const lokaalMakelaars = require('./makelaars.json');

const WEBHOOK_URL = process.env.WEBHOOK_URL;
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;
const SOURCES_URL = process.env.SOURCES_URL;

if (!WEBHOOK_URL || !WEBHOOK_SECRET) {
  console.error('WEBHOOK_URL en WEBHOOK_SECRET zijn verplicht');
  process.exit(1);
}

// Haal makelaar-lijst op uit Lovable (admin-beheerde lijst)
// Als dat mislukt, gebruik lokale fallback uit makelaars.json
async function getMakelaars() {
  if (SOURCES_URL) {
    try {
      const res = await axios.get(SOURCES_URL, {
        headers: { Authorization: `Bearer ${WEBHOOK_SECRET}` },
        timeout: 10000
      });
      if (Array.isArray(res.data) && res.data.length > 0) {
        console.log(`${res.data.length} makelaars opgehaald uit Lovable`);
        return res.data;
      }
    } catch (err) {
      console.warn('Ophalen van Lovable mislukt, gebruik lokale fallback:', err.message);
    }
  }
  const actief = lokaalMakelaars.filter(m => m.actief);
  console.log(`${actief.length} makelaars uit lokaal bestand`);
  return actief;
}

// Scrape één makelaar-pagina
async function scrapeMakelaar(makelaar) {
  const woningen = [];

  try {
    const res = await axios.get(makelaar.aanbod_url || makelaar.url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; HuurwoningenBot/1.0; +https://huurwoningen.in)',
        'Accept-Language': 'nl-NL,nl;q=0.9'
      },
      timeout: 15000
    });

    const $ = cheerio.load(res.data);
    const sel = makelaar.selectors || {};
    const lijstSelector = sel.lijst || 'a[href]';

    $(lijstSelector).each((i, el) => {
      try {
        // URL ophalen
        const urlEl = sel.url ? $(el).find(sel.url) : $(el);
        let href = urlEl.attr(sel.url_attribuut || 'href') || $(el).attr('href');
        if (!href) return;
        if (!href.startsWith('http')) {
          const base = new URL(makelaar.aanbod_url || makelaar.url);
          href = href.startsWith('/') ? `${base.origin}${href}` : `${base.origin}/${href}`;
        }

        // Velden ophalen
        const rawData = {};
        const veldNamen = ['huurprijs', 'kamers', 'oppervlakte', 'type', 'beschikbaar'];
        for (const veld of veldNamen) {
          if (sel[veld]) {
            const tekst = $(el).find(sel[veld]).first().text().trim();
            if (tekst) rawData[veld] = tekst;
          }
        }

        // Normaliseer
        const woning = normalizeProperty(rawData, {
          url: href,
          stad: makelaar.stad,
          provincie: makelaar.provincie,
          makelaar: makelaar.naam
        });

        // Sla over als geen huurprijs gevonden
        if (!woning.huurprijs_cents) return;

        woningen.push(woning);
      } catch (e) {
        // Individueel item overslaan bij fout
      }
    });

    console.log(`  ${makelaar.naam}: ${woningen.length} woningen gevonden`);
  } catch (err) {
    console.error(`  ${makelaar.naam}: fout bij scrapen — ${err.message}`);
  }

  return woningen;
}

// Stuur woningen in batches van 100 naar de webhook
async function stuurNaarWebhook(woningen) {
  const BATCH = 100;
  let verstuurd = 0;

  for (let i = 0; i < woningen.length; i += BATCH) {
    const batch = woningen.slice(i, i + BATCH);
    try {
      await axios.post(WEBHOOK_URL, { woningen: batch }, {
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-secret': WEBHOOK_SECRET
        },
        timeout: 30000
      });
      verstuurd += batch.length;
      console.log(`Webhook: ${verstuurd}/${woningen.length} woningen verstuurd`);
    } catch (err) {
      console.error(`Webhook fout bij batch ${i / BATCH + 1}: ${err.message}`);
    }

    // Kleine pauze tussen batches
    if (i + BATCH < woningen.length) {
      await new Promise(r => setTimeout(r, 1000));
    }
  }

  return verstuurd;
}

// Hoofdfunctie
async function main() {
  console.log(`\n=== Huurwoningen.in scraper gestart: ${new Date().toISOString()} ===\n`);

  const makelaars = await getMakelaars();
  if (makelaars.length === 0) {
    console.log('Geen actieve makelaars gevonden. Klaar.');
    return;
  }

  const alleWoningen = [];

  for (const makelaar of makelaars) {
    console.log(`Scrapen: ${makelaar.naam} (${makelaar.aanbod_url || makelaar.url})`);
    const woningen = await scrapeMakelaar(makelaar);
    alleWoningen.push(...woningen);

    // Pauze tussen makelaars om niet geblokkeerd te worden
    await new Promise(r => setTimeout(r, 2000));
  }

  console.log(`\nTotaal gevonden: ${alleWoningen.length} woningen`);

  if (alleWoningen.length > 0) {
    const verstuurd = await stuurNaarWebhook(alleWoningen);
    console.log(`\nKlaar: ${verstuurd} woningen verstuurd naar webhook`);
  } else {
    console.log('\nNiets te versturen.');
  }

  console.log(`\n=== Scraper klaar: ${new Date().toISOString()} ===\n`);
}

main().catch(err => {
  console.error('Onverwachte fout:', err);
  process.exit(1);
});
