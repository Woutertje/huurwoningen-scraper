'use strict';

// Veld-labels die makelaars gebruiken, genormaliseerd naar onze database-velden
const LABEL_MAP = {
  huurprijs: [
    'huurprijs', 'huur p.m.', 'huur per maand', 'per maand', 'maandprijs',
    'huursom', 'prijs per maand', 'huur/mnd', 'huur p/m', 'vraagprijs',
    'kale huur', 'huurkosten', 'huurprijs per maand'
  ],
  oppervlakte: [
    'oppervlakte', 'woonoppervlak', 'woonoppervlakte', 'gebruiksoppervlak',
    'gebruiksoppervlakte wonen', 'woonopp.', 'opp.', 'm²', 'vloeroppervlak'
  ],
  kamers: [
    'kamers', 'aantal kamers', 'slaapkamers', 'aantal slaapkamers',
    'kamers (slaapkamers)', 'kamer', 'ruimtes'
  ],
  type: [
    'type woning', 'woningtype', 'soort woning', 'type', 'soort object',
    'object type', 'woning type'
  ],
  beschikbaar: [
    'beschikbaar per', 'beschikbaar vanaf', 'aanvaarding', 'per direct',
    'oplevering', 'vrij per', 'beschikbaar'
  ]
};

// Zet een label-string om naar ons database-veld
function normalizeLabel(raw) {
  const lower = raw.toLowerCase().trim();
  for (const [field, labels] of Object.entries(LABEL_MAP)) {
    if (labels.some(l => lower.includes(l))) return field;
  }
  return null;
}

// Haal een getal uit een string (bijv. "€ 1.200,-" → 1200)
function extractNumber(str) {
  if (!str) return null;
  const cleaned = str.replace(/[^\d,\.]/g, '').replace(',', '.');
  const num = parseFloat(cleaned);
  return isNaN(num) ? null : Math.round(num);
}

// Zet huurprijs om naar centen
function parsePriceCents(str) {
  const euros = extractNumber(str);
  return euros ? euros * 100 : null;
}

// Bepaal woningtype
function normalizeType(str) {
  if (!str) return 'onbekend';
  const lower = str.toLowerCase();
  if (lower.includes('appartement') || lower.includes('flat')) return 'appartement';
  if (lower.includes('studio')) return 'studio';
  if (lower.includes('kamer')) return 'kamer';
  if (lower.includes('huis') || lower.includes('woning') || lower.includes('eengezins')) return 'huis';
  return 'onbekend';
}

// Verwerk een object van ruwe label→waarde paren naar genormaliseerde woning
function normalizeProperty(raw, defaults = {}) {
  const result = {
    url: defaults.url || null,
    stad: defaults.stad || null,
    provincie: defaults.provincie || null,
    makelaar: defaults.makelaar || null,
    huurprijs_cents: null,
    oppervlakte: null,
    kamers: null,
    type: 'onbekend',
    beschikbaar_per: null,
  };

  for (const [rawLabel, rawValue] of Object.entries(raw)) {
    const field = normalizeLabel(rawLabel);
    if (!field || !rawValue) continue;

    switch (field) {
      case 'huurprijs':
        result.huurprijs_cents = parsePriceCents(rawValue);
        break;
      case 'oppervlakte':
        result.oppervlakte = extractNumber(rawValue);
        break;
      case 'kamers':
        result.kamers = extractNumber(rawValue);
        break;
      case 'type':
        result.type = normalizeType(rawValue);
        break;
      case 'beschikbaar':
        result.beschikbaar_per = rawValue.trim();
        break;
    }
  }

  // Type afleiden uit URL als nog onbekend
  if (result.type === 'onbekend' && result.url) {
    result.type = normalizeType(result.url);
  }

  return result;
}

module.exports = { normalizeProperty, normalizeLabel, parsePriceCents };
