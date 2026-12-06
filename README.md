# Huurwoningen.in Scraper

Dagelijkse scraper voor huurwoningen.in. Draait via GitHub Actions, volledig gratis.

## Hoe het werkt

1. GitHub Actions start elke dag om 06:00
2. De scraper haalt actieve makelaars op via `/api/scraper/sources`
3. Elke makelaar-pagina wordt gescraped met Cheerio
4. Gevonden woningen worden genormaliseerd (huurprijs, kamers, m2, type)
5. Woningen worden in batches van 100 gestuurd naar `/api/public/n8n/webhook`
6. De webhook matcht woningen met zoekprofielen en stuurt notificaties

## GitHub Secrets vereist

| Secret | Waarde |
|--------|--------|
| `WEBHOOK_URL` | `https://huurwoningen.in/api/public/n8n/webhook` |
| `WEBHOOK_SECRET` | Waarde van N8N_WEBHOOK_SECRET uit Lovable |
| `SOURCES_URL` | `https://huurwoningen.in/api/scraper/sources` |

## Handmatig starten

GitHub → Actions → "Dagelijkse scraper" → "Run workflow"

## Makelaar toevoegen

### Via Lovable admin (aanbevolen)
Ga naar huurwoningen.in/admin → Makelaars → Toevoegen

### Via makelaars.json (fallback)
Voeg een object toe aan `scraper/makelaars.json`:

```json
{
  "naam": "Naam van de makelaar",
  "aanbod_url": "https://www.makelaar.nl/huurwoningen",
  "stad": "Groningen",
  "provincie": "Groningen",
  "actief": true,
  "selectors": {
    "lijst": ".property-item",
    "url": "a",
    "url_attribuut": "href",
    "huurprijs": ".price",
    "kamers": ".rooms",
    "oppervlakte": ".size",
    "type": ".type"
  }
}
```

De CSS selectors vind je door de makelaar-website te openen, rechtermuisknop → Inspecteren,
en te zoeken naar de HTML-elementen die de woninggegevens bevatten.

## Structuur

```
scraper/
  index.js        hoofdscript
  normalizer.js   veld-normalisatie (labels → database velden)
  makelaars.json  lokale fallback voor makelaars
  package.json    dependencies (axios, cheerio)
.github/
  workflows/
    daily-scrape.yml  GitHub Actions cron job
```
