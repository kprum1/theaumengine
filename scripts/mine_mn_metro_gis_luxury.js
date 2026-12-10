#!/usr/bin/env node
'use strict';

/**
 * Click Contacts — Twin Cities 4-County $1M+ Residential Luxury GIS Miner ($0 API Cost)
 *
 * Mines verified $1M+ residential homesteads with full GIS Property Specs
 * (sqft, beds, baths, buildYear, lotAcres, annualTax, salePrice/saleDate,
 * subdivision, schoolDistrict, lat/lng) across four Twin Cities luxury counties:
 *   - Washington County (Dellwood, Stillwater, Afton, Woodbury, Mahtomedi, Lake Elmo)
 *   - Ramsey County     (North Oaks, White Bear Lake, St. Paul Summit/Highland, Shoreview)
 *   - Dakota County     (Sunfish Lake, Mendota Heights, Eagan, Lakeville, Burnsville)
 *   - Scott County      (Prior Lake, Savage, Shakopee, Credit River)
 *
 * Usage:
 *   node scripts/mine_mn_metro_gis_luxury.js --dry-run
 *   node scripts/mine_mn_metro_gis_luxury.js --apply
 *   node scripts/mine_mn_metro_gis_luxury.js --apply --counties=ramsey,washington --min-value=1000000
 */

const path = require('path');
const admin = require(path.join(__dirname, '../functions/node_modules/firebase-admin'));
const { extractArcgisLatLng } = require('./lib/gis_geo');
const {
  extractWashingtonParcelSpecs,
  extractRamseyParcelSpecs,
  extractDakotaParcelSpecs,
  extractScottParcelSpecs,
  formatPropertySpecSignals,
} = require('../functions/lib/property_specs');

const ENTITY_SKIP_REGEX = /\b(llc|inc|corp|ltd|llp|lp|company|co\.|association|assoc|hoa|church|diocese|school|university|college|hospital|clinic|city of|county of|state of|town of|township|metropolitan|authority|commission|district|housing|apartments?|cooperative|co-op|bank|credit union|properties|holdings|investments|ventures|partners|capital|development|realty|foundation|golf|country club|marina|railroad|cemetery|senior|assisted|living)\b/i;
const TRUST_PREFIX_REGEX = /^(trs\s+agr|trust\s+agr|rev\s+tr|revoc\s+tr|irrev\s+tr|the)\s+/i;
const TRUST_SUFFIX_REGEX = /\b(revocable|irrevocable|revoc|irrev|living|liv|family|joint|declaration|agreement|agr)?\s*(trust(ee)?s?|trs|tr|et\s*al)\b.*$/i;
const HAS_TRUST_TOKEN_REGEX = /\b(trs|trust|trustee|revoc|irrev|liv\s+trs)\b/i;

function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    dryRun: true,
    minValue: 1000000,
    limitPerCounty: 5000,
    counties: ['washington', 'ramsey', 'dakota', 'scott'],
  };
  for (const arg of argv) {
    if (arg === '--apply') opts.dryRun = false;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg.startsWith('--min-value=')) opts.minValue = Math.max(500000, Number(arg.slice('--min-value='.length)) || 1000000);
    else if (arg.startsWith('--limit-per-county=')) opts.limitPerCounty = Math.max(1, Number(arg.slice('--limit-per-county='.length)) || 5000);
    else if (arg.startsWith('--counties=')) {
      opts.counties = arg.slice('--counties='.length).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
    }
  }
  return opts;
}

function titleCase(str) {
  if (!str) return '';
  return String(str)
    .trim()
    .toLowerCase()
    .replace(/\b([a-z])/g, (_, c) => c.toUpperCase());
}

function fmtMoney(val) {
  const n = Number(val) || 0;
  if (n >= 1000000) return `$${(n / 1000000).toFixed(2)}M`;
  if (n >= 1000) return `$${Math.round(n / 1000)}K`;
  return `$${Math.round(n)}`;
}

function cleanStreetAddress(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  // Strip trailing ", CITY" or ", MN 55xxx" when situs includes city/state
  s = s.replace(/,\s*[A-Za-z\s.-]+(,\s*MN\s*\d{5}(-\d{4})?)?$/i, '').trim();
  s = s.replace(/\s+(?:MN|Minnesota)\s+\d{5}(?:-\d{4})?$/i, '').trim();
  return titleCase(s.replace(/\s+/g, ' '));
}

function normalizeCity(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/^(TOWN OF|CITY OF)\s+/i, '').replace(/\s+TWP$/i, '').trim();
  return titleCase(s);
}

function extractZip(raw) {
  const m = String(raw || '').match(/\b(55\d{3}|56\d{3})\b/);
  return m ? m[1] : '';
}

function parseIndividualName(rawName, { lastFirst = false } = {}) {
  if (!rawName || typeof rawName !== 'string') return null;
  let cleaned = rawName.trim().replace(/\s+/g, ' ');
  if (!cleaned || ENTITY_SKIP_REGEX.test(cleaned)) return null;

  // Strip benign revocable/family trust wrappers to recover individual homeowner name
  cleaned = cleaned.replace(TRUST_PREFIX_REGEX, '').replace(TRUST_SUFFIX_REGEX, '').trim();
  cleaned = cleaned.replace(/[,;]+$/, '').trim();
  if (!cleaned || ENTITY_SKIP_REGEX.test(cleaned)) return null;

  // Split joint owners ("JOHN & JANE DOE" or "DOE JOHN & JANE")
  const jointParts = cleaned.split(/\s*(?:&|\bAND\b)\s*/i).map(s => s.trim()).filter(Boolean);
  let primary = jointParts[0] || '';
  let coOwnerName = jointParts[1] ? titleCase(jointParts[1]) : null;

  const tokens = primary.split(/\s+/).filter(t => t && !/^[.,]+$/.test(t));
  if (tokens.length === 1 && jointParts[1]) {
    // e.g. "KENNETH & JILL SHIMOTA" -> primary="KENNETH", joint="JILL SHIMOTA"
    const jt = jointParts[1].split(/\s+/).filter(Boolean);
    if (jt.length >= 2) {
      const first = titleCase(tokens[0]);
      const last = titleCase(jt[jt.length - 1]);
      if (first.length >= 2 && last.length >= 2 && !/\d/.test(first + last)) {
        return { firstName: first, lastName: last, coOwnerName: titleCase(jointParts[1]) };
      }
    }
    return null;
  }
  if (tokens.length < 2) return null;

  let firstName, lastName;
  if (lastFirst) {
    lastName = titleCase(tokens[0]);
    firstName = titleCase(tokens[1]);
  } else {
    firstName = titleCase(tokens[0]);
    lastName = titleCase(tokens[tokens.length - 1]);
  }

  if (firstName.length < 2 || lastName.length < 2) return null;
  if (/\d/.test(firstName) || /\d/.test(lastName)) return null;

  return { firstName, lastName, coOwnerName };
}

async function fetchArcgisPaginated({ url, where, outFields, returnGeometry = true, pageSize = 1000, maxRecords = 5000 }) {
  const all = [];
  let offset = 0;
  while (all.length < maxRecords) {
    const params = new URLSearchParams({
      where,
      outFields,
      returnGeometry: returnGeometry ? 'true' : 'false',
      ...(returnGeometry ? { outSR: '4326' } : {}),
      resultOffset: String(offset),
      resultRecordCount: String(Math.min(pageSize, maxRecords - all.length)),
      f: 'json',
    });
    const resp = await fetch(`${url}?${params.toString()}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(30000),
    });
    const data = await resp.json();
    if (data.error) throw new Error(JSON.stringify(data.error));
    const feats = Array.isArray(data.features) ? data.features : [];
    all.push(...feats);
    if (!data.exceededTransferLimit && feats.length < pageSize) break;
    if (feats.length === 0) break;
    offset += feats.length;
  }
  return all;
}

const COUNTY_CONFIGS = {
  washington: {
    label: 'Washington County',
    source: 'WashingtonCounty_GIS_$1M+_Homestead',
    tag: '📋 Washington County',
    url: 'https://maps.co.washington.mn.us/arcgis/rest/services/GISViewer/Parcels/MapServer/0/query',
    where: (minVal) => `EMV_TOTAL >= ${minVal} AND HOMESTEAD = 'Y'`,
    outFields: 'PIN,OWNER_NAME,OWNER_MORE,SITUS_ADDRESS,CITY,CITY_USPS,ZIP,EMV_TOTAL,EMV_LAND,EMV_BLDG,FIN_SQ_FT,YEAR_BUILT,Acres_Poly,sq_ft_Poly,SALE_VALUE,SALE_DATE,HOMESTEAD,USE1_DESC,DWELL_TYPE,HOME_STYLE,PLAT_NAME,SCHOOL_DST',
    returnGeometry: true,
    parseFeature(feat) {
      const a = feat.attributes || {};
      const homeValue = Number(a.EMV_TOTAL || 0);
      const pid = String(a.PIN || '').trim();
      const addr = cleanStreetAddress(a.SITUS_ADDRESS);
      const city = normalizeCity(a.CITY_USPS || a.CITY);
      const zip = extractZip(a.ZIP);
      if (!pid || !addr || !city || homeValue <= 0) return null;

      // Washington OWNER_NAME is "LAST FIRST [MIDDLE]" for individuals, and "FIRST [MIDDLE] LAST TRS" for trusts
      const rawOwner = String(a.OWNER_NAME || '').trim();
      const isTrustFormat = TRUST_PREFIX_REGEX.test(rawOwner) || HAS_TRUST_TOKEN_REGEX.test(rawOwner);
      const parsed = parseIndividualName(rawOwner, { lastFirst: !isTrustFormat });
      if (!parsed) return null;

      const coords = extractArcgisLatLng(feat.geometry);
      const specs = extractWashingtonParcelSpecs(a);
      const coOwner = parsed.coOwnerName || (a.OWNER_MORE ? titleCase(String(a.OWNER_MORE)) : null);
      return {
        pid: `WA-${pid}`,
        rawPid: pid,
        county: 'Washington',
        firstName: parsed.firstName,
        lastName: parsed.lastName,
        coOwnerName: coOwner,
        propertyAddress: addr,
        city,
        zip,
        homeValue,
        coords,
        specs,
      };
    },
  },

  ramsey: {
    label: 'Ramsey County',
    source: 'RamseyCounty_GIS_$1M+_Homestead',
    tag: '📋 Ramsey County',
    url: 'https://maps.co.ramsey.mn.us/arcgis/rest/services/MapRamsey/MapRamseyOperationalLayersAll/MapServer/83/query',
    where: (minVal) => `EMVTotal >= ${minVal} AND HomesteadYN = 'Y'`,
    outFields: 'ParcelID,OwnerName,OwnerName1,OwnerName2,HomesteadName1,HomesteadName2,SiteAddress,SiteCityName,SiteCityNameUSPS,SiteZIP5,EMVTotal,EMVLand,EMVBuilding,TotalTax,LivingAreaSquareFeet,BedRoom,Stories,YearBuilt,ParcelAcresPolygon,ParcelAcresDeed,ParcelSquareFeet,SalePrice,LastSaleDate,HomesteadYN,HomesteadDescription,UseType1,DwellingType,PlatName,SchoolDistrictName,SchoolDistrictNumber,Latitude,Longitude',
    returnGeometry: false,
    parseFeature(feat) {
      const a = feat.attributes || {};
      const homeValue = Number(a.EMVTotal || 0);
      const pid = String(a.ParcelID || '').trim();
      const addr = cleanStreetAddress(a.SiteAddress);
      const city = normalizeCity(a.SiteCityName || a.SiteCityNameUSPS);
      const zip = extractZip(a.SiteZIP5);
      if (!pid || !addr || !city || homeValue <= 0) return null;

      // Prefer HomesteadName1 (always individual person even when OwnerName1 is a trust!)
      const preferredName = String(a.HomesteadName1 || a.OwnerName1 || a.OwnerName || '').trim();
      const parsed = parseIndividualName(preferredName, { lastFirst: false });
      if (!parsed) return null;

      const lat = Number(a.Latitude);
      const lng = Number(a.Longitude);
      const coords = (Number.isFinite(lat) && Number.isFinite(lng) && lat > 43 && lat < 49 && lng < -89 && lng > -97)
        ? { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) }
        : null;
      const specs = extractRamseyParcelSpecs(a);
      const coOwner = a.HomesteadName2 ? titleCase(String(a.HomesteadName2))
        : (a.OwnerName2 ? titleCase(String(a.OwnerName2)) : parsed.coOwnerName);

      return {
        pid: `RA-${pid}`,
        rawPid: pid,
        county: 'Ramsey',
        firstName: parsed.firstName,
        lastName: parsed.lastName,
        coOwnerName: coOwner,
        propertyAddress: addr,
        city,
        zip,
        homeValue,
        coords,
        specs,
      };
    },
  },

  dakota: {
    label: 'Dakota County',
    source: 'DakotaCounty_GIS_$1M+_Homestead',
    tag: '📋 Dakota County',
    url: 'https://gis2.co.dakota.mn.us/arcgis/rest/services/DCGIS_OL_PropertyInformation/MapServer/71/query',
    where: (minVal) => `TOTALVAL >= ${minVal} AND HOMESTEAD = 'FULL HOMESTEAD' AND USE1_DESC LIKE 'RES%'`,
    outFields: 'PIN,FULLNAME,JOINT_OWNER,SITEADDRESS,PHOUSE,PSTREET,OWN_ADD_L1,OWN_ADD_L3,MUNICIPALITY,P_CITY_ST_ZIP,TOTALVAL,LANDVAL,BLDGVAL,TOTAL_TAX,FNSHD_SF,ABOVEGRD_SF,BEDS,BATH,YEAR_BUILT,YRBUILT,TOTAL_ACRES,SALE_DATE,SALE_VALUE,HOMESTEAD,USE1_DESC,DWELL_TYPE,Plat,SCHOOL_DST',
    returnGeometry: true,
    parseFeature(feat) {
      const a = feat.attributes || {};
      const homeValue = Number(a.TOTALVAL || 0);
      const pid = String(a.PIN || '').trim();
      const rawSite = String(a.SITEADDRESS || '').trim()
        || [a.PHOUSE, a.PSTREET].filter(Boolean).join(' ').trim()
        || String(a.OWN_ADD_L1 || '').trim();
      const addr = cleanStreetAddress(rawSite);
      const city = normalizeCity(a.MUNICIPALITY);
      const zip = extractZip(a.P_CITY_ST_ZIP || a.OWN_ADD_L3);
      if (!pid || !addr || !city || homeValue <= 0) return null;

      const parsed = parseIndividualName(String(a.FULLNAME || ''), { lastFirst: false });
      if (!parsed) return null;

      const coords = extractArcgisLatLng(feat.geometry);
      const specs = extractDakotaParcelSpecs(a);
      const coOwner = a.JOINT_OWNER ? titleCase(String(a.JOINT_OWNER)) : parsed.coOwnerName;

      return {
        pid: `DA-${pid}`,
        rawPid: pid,
        county: 'Dakota',
        firstName: parsed.firstName,
        lastName: parsed.lastName,
        coOwnerName: coOwner,
        propertyAddress: addr,
        city,
        zip,
        homeValue,
        coords,
        specs,
      };
    },
  },

  scott: {
    label: 'Scott County',
    source: 'ScottCounty_GIS_$1M+_Homestead',
    tag: '📋 Scott County',
    url: 'https://gis.co.scott.mn.us/arcgis/rest/services/AGOL/SC_PARCELS_AGOL_WM/MapServer/0/query',
    where: (minVal) => `EMVTotal >= ${minVal} AND HomesteadYesNo = 'Y' AND NumBedrooms > 0`,
    outFields: 'PID,TaxPayerName,TaxPayerFirst,TaxPayerLast,PropertyAddress,PropertyCity,PropertyZip,EMVTotal,EMVLand,EMVImprove,AGLASqFt,BasementFinishedSqft,NumBedrooms,NumBathRooms,YearBuilt,GISAcres,DeededAcres,LastSalePrice,LastSaleDate,HomesteadYesNo,Classification,ArchitectureDesc,PlatName,SchoolDistrict',
    returnGeometry: true,
    parseFeature(feat) {
      const a = feat.attributes || {};
      const homeValue = Number(a.EMVTotal || 0);
      const pid = String(a.PID || '').trim();
      const city = normalizeCity(a.PropertyCity);
      const zip = extractZip(a.PropertyZip || a.PropertyAddress);
      // Scott PropertyAddress looks like "19099 HIGHVIEW CT Prior Lake, MN 55372"
      let rawAddr = String(a.PropertyAddress || '').trim();
      if (city) {
        rawAddr = rawAddr.replace(new RegExp(`\\s+${city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:,\\s*MN.*)?$`, 'i'), '');
      }
      const addr = cleanStreetAddress(rawAddr);
      if (!pid || !addr || !city || homeValue <= 0) return null;

      let parsed = null;
      const tf = String(a.TaxPayerFirst || '').trim();
      const tl = String(a.TaxPayerLast || '').trim();
      if (tf && tl && !ENTITY_SKIP_REGEX.test(`${tf} ${tl}`)) {
        parsed = parseIndividualName(`${tf.split(/\s*&\s*/)[0]} ${tl}`, { lastFirst: false });
      }
      if (!parsed) {
        parsed = parseIndividualName(String(a.TaxPayerName || ''), { lastFirst: true });
      }
      if (!parsed) return null;

      const coords = extractArcgisLatLng(feat.geometry);
      const specs = extractScottParcelSpecs(a);

      return {
        pid: `SC-${pid}`,
        rawPid: pid,
        county: 'Scott',
        firstName: parsed.firstName,
        lastName: parsed.lastName,
        coOwnerName: parsed.coOwnerName,
        propertyAddress: addr,
        city,
        zip,
        homeValue,
        coords,
        specs,
      };
    },
  },
};

function buildMasterLeadDoc(item, cfg, nowIso) {
  const fitScore = item.homeValue >= 5000000 ? 95
    : item.homeValue >= 3000000 ? 90
    : item.homeValue >= 2000000 ? 85
    : item.homeValue >= 1500000 ? 80
    : 75;
  const timingScore = (item.specs.yearsOwned !== undefined && item.specs.yearsOwned >= 15) ? 84
    : (item.specs.yearsOwned !== undefined && item.specs.yearsOwned <= 2) ? 80
    : 74;
  const signals = formatPropertySpecSignals(item.specs, {
    homeValue: item.homeValue,
    city: item.city,
  });
  signals.push(`📍 ${cfg.label} MN verified GIS record`);

  return {
    firstName: item.firstName,
    lastName: item.lastName,
    name: `${item.firstName} ${item.lastName}`.trim(),
    ...(item.coOwnerName ? { coOwnerName: item.coOwnerName } : {}),
    city: item.city,
    state: 'MN',
    location: `${item.city}, MN`,
    zip: item.zip || '',
    county: item.county,
    ...(item.coords ? { lat: item.coords.lat, lng: item.coords.lng } : {}),
    propertyAddress: item.propertyAddress,
    propertyPid: item.pid,
    homeValue: Math.round(item.homeValue),
    ...item.specs,
    fitScore,
    timingScore,
    priorityScore: Math.round((fitScore * 0.65) + (timingScore * 0.35)),
    assets: fmtMoney(item.homeValue),
    nicheId: 'henrys',
    niche: 'High Net Worth Homeowner',
    vertical: 'real_estate',
    verticals: ['real_estate', 'financial_advisor'],
    reNicheId: 're-high-equity',
    dealSide: 'Listing',
    status: 'New',
    source: cfg.source,
    enrichmentStatus: 'pending',
    signals,
    tags: ['🏡 Property-Backed HNW', cfg.tag],
    _fromFirestore: false,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

async function main() {
  const opts = parseArgs();
  console.log(`\nClick Contacts — MN 4-County $1M+ Luxury GIS Miner ($0 API Cost)`);
  console.log(`Mode: ${opts.dryRun ? 'DRY RUN (no writes)' : 'LIVE APPLY'} | MinValue: $${opts.minValue.toLocaleString()} | Counties: ${opts.counties.join(', ')}\n`);

  const saPath = path.join(__dirname, 'serviceAccountKey.json');
  if (!admin.apps.length) {
    admin.initializeApp({ credential: admin.credential.cert(require(saPath)) });
  }
  const db = admin.firestore();

  // Build dedupe sets from existing MN master_leads
  const existingPids = new Set();
  const existingAddrKeys = new Set();
  const snap = await db.collection('master_leads')
    .where('state', '==', 'MN')
    .select('propertyPid', 'propertyAddress', 'city')
    .get();
  for (const doc of snap.docs) {
    const d = doc.data() || {};
    if (d.propertyPid) existingPids.add(String(d.propertyPid).trim());
    if (d.propertyAddress && d.city) {
      existingAddrKeys.add(`${String(d.propertyAddress).toLowerCase().trim()}|${String(d.city).toLowerCase().trim()}`);
    }
  }
  console.log(`Loaded ${snap.size.toLocaleString()} existing MN master_leads for deduplication.\n`);

  const nowIso = new Date().toISOString();
  const grandTotals = { fetched: 0, valid: 0, skippedEntityOrBad: 0, duplicates: 0, written: 0, withSqft: 0, withCoords: 0 };

  for (const key of opts.counties) {
    const cfg = COUNTY_CONFIGS[key];
    if (!cfg) {
      console.warn(`Unknown county "${key}" — skipping.`);
      continue;
    }
    console.log(`── ${cfg.label} ─────────────────────────────────────────────`);
    const features = await fetchArcgisPaginated({
      url: cfg.url,
      where: cfg.where(opts.minValue),
      outFields: cfg.outFields,
      returnGeometry: cfg.returnGeometry,
      maxRecords: opts.limitPerCounty,
    });

    const toWrite = [];
    let skipped = 0;
    let dups = 0;
    let withSqft = 0;
    let withCoords = 0;
    const cityCounts = {};

    for (const feat of features) {
      const parsed = cfg.parseFeature(feat);
      if (!parsed) { skipped++; continue; }
      const addrKey = `${parsed.propertyAddress.toLowerCase()}|${parsed.city.toLowerCase()}`;
      if (existingPids.has(parsed.pid) || existingPids.has(parsed.rawPid) || existingAddrKeys.has(addrKey)) {
        dups++;
        continue;
      }
      existingPids.add(parsed.pid);
      existingAddrKeys.add(addrKey);

      const doc = buildMasterLeadDoc(parsed, cfg, nowIso);
      if (doc.sqft) withSqft++;
      if (doc.lat && doc.lng) withCoords++;
      cityCounts[doc.city] = (cityCounts[doc.city] || 0) + 1;
      toWrite.push(doc);
    }

    const topCities = Object.entries(cityCounts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([c, n]) => `${c} (${n})`)
      .join(', ');

    console.log(`  Fetched: ${features.length} | New Valid Homeowners: ${toWrite.length} | With SqFt: ${withSqft} | With Lat/Lng: ${withCoords} | Skipped Entities: ${skipped} | Duplicates: ${dups}`);
    console.log(`  Top Cities: ${topCities || '(none)'}`);
    toWrite.slice(0, 3).forEach((d, idx) => {
      console.log(`    ${idx + 1}. ${d.name} | ${d.propertyAddress}, ${d.city} ${d.zip} | ${d.assets} | sqft=${d.sqft || '-'} beds=${d.beds || '-'} yr=${d.buildYear || '-'}`);
    });

    if (!opts.dryRun && toWrite.length > 0) {
      let batch = db.batch();
      let ops = 0;
      for (const docData of toWrite) {
        const ref = db.collection('master_leads').doc();
        batch.set(ref, docData);
        ops++;
        if (ops >= 400) {
          await batch.commit();
          batch = db.batch();
          ops = 0;
        }
      }
      if (ops > 0) await batch.commit();
      grandTotals.written += toWrite.length;
      console.log(`  ✅ Committed ${toWrite.length.toLocaleString()} leads to Firestore master_leads.`);
    }

    grandTotals.fetched += features.length;
    grandTotals.valid += toWrite.length;
    grandTotals.skippedEntityOrBad += skipped;
    grandTotals.duplicates += dups;
    grandTotals.withSqft += withSqft;
    grandTotals.withCoords += withCoords;
    console.log('');
  }

  console.log(`=== SUMMARY (${opts.dryRun ? 'DRY RUN' : 'COMMITTED LIVE'}) ===`);
  console.log(JSON.stringify(grandTotals, null, 2));
  process.exit(0);
}

main().catch(err => {
  console.error('MN 4-County GIS miner failed:', err);
  process.exit(1);
});
