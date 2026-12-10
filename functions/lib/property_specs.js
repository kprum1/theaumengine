'use strict';

/**
 * Canonical Real Estate Property Specs Schema, Normalization & Signal Formatting.
 * Shared across Cloud Functions (enrichment, search, CRM, Gemini), GIS miners,
 * and backfill scripts. Pure/stateless — zero external dependencies.
 */

const SQFT_PER_ACRE = 43560;

const PROPERTY_SPEC_FIELDS = [
  'sqft',
  'beds',
  'baths',
  'stories',
  'garageSpaces',
  'buildYear',
  'lotSqFt',
  'lotAcres',
  'propertyType',
  'landValue',
  'buildingValue',
  'annualTax',
  'taxDelinquentYear',
  'salePrice',
  'saleDate',
  'saleDeedType',
  'yearsOwned',
  'homesteadStatus',
  'ownerOccupied',
  'subdivision',
  'schoolDistrict',
  'estimatedEquity',
  'equityPercent',
  'openMortgageBalance',
  'avmValue',
  'propertyDetailsSource',
  'propertyDetailsEnrichedAt',
];

function _cleanStr(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function _toPosInt(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[^0-9.-]/g, ''));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n);
}

function _toPosNum(v, decimals = 2) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[^0-9.-]/g, ''));
  if (!Number.isFinite(n) || n <= 0) return null;
  const factor = Math.pow(10, decimals);
  return Math.round(n * factor) / factor;
}

function _toNonNegInt(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[^0-9.-]/g, ''));
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

function _toBuildYear(v) {
  const yr = _toPosInt(v);
  if (!yr || yr < 1700 || yr > 2100) return null;
  return yr;
}

function _normalizeSaleDate(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // ArcGIS epoch milliseconds (e.g. 1721347200000)
    const dt = new Date(raw);
    const yr = dt.getUTCFullYear();
    if (yr >= 1900 && yr <= 2100) {
      const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
      const dy = String(dt.getUTCDate()).padStart(2, '0');
      return `${yr}-${mo}-${dy}`;
    }
    return '';
  }
  const s = _cleanStr(String(raw ?? ''));
  if (!s || /^0+$/.test(s)) return '';
  if (/^\d{11,14}$/.test(s)) {
    return _normalizeSaleDate(Number(s));
  }
  // YYYYMM (Hennepin GIS format, e.g. "202609")
  const ym6 = s.match(/^(\d{4})(\d{2})$/);
  if (ym6) {
    const yr = Number(ym6[1]);
    const mo = Number(ym6[2]);
    if (yr >= 1900 && yr <= 2100 && mo >= 1 && mo <= 12) {
      return `${ym6[1]}-${ym6[2]}`;
    }
    return '';
  }
  // YYYY-MM-DD or ISO timestamp
  const iso = s.match(/^(\d{4})-(\d{2})(?:-(\d{2}))?/);
  if (iso) {
    const yr = Number(iso[1]);
    const mo = Number(iso[2]);
    if (yr >= 1900 && yr <= 2100 && mo >= 1 && mo <= 12) {
      return iso[3] ? `${iso[1]}-${iso[2]}-${iso[3]}` : `${iso[1]}-${iso[2]}`;
    }
  }
  // MM/DD/YYYY
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (us) {
    const yr = Number(us[3]);
    const mo = String(us[1]).padStart(2, '0');
    const dy = String(us[2]).padStart(2, '0');
    if (yr >= 1900 && yr <= 2100) return `${yr}-${mo}-${dy}`;
  }
  return '';
}

function _computeYearsOwned(saleDate, nowYear = new Date().getUTCFullYear()) {
  if (!saleDate) return null;
  const m = String(saleDate).match(/^(\d{4})/);
  if (!m) return null;
  const yr = Number(m[1]);
  if (!Number.isFinite(yr) || yr < 1900 || yr > nowYear) return null;
  return Math.max(0, nowYear - yr);
}

function _titleCaseWords(raw) {
  const s = _cleanStr(raw);
  if (!s) return '';
  return s.toLowerCase().replace(/\b([a-z])/g, (_, c) => c.toUpperCase());
}

function _fmtMoneyShort(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1000000) return `$${(n / 1000000).toFixed(2)}M`;
  if (n >= 1000) return `$${Math.round(n / 1000)}K`;
  return `$${Math.round(n).toLocaleString('en-US')}`;
}

/**
 * Normalize raw/heterogeneous property attributes into the canonical schema.
 * Only populates valid non-empty fields so patches never overwrite good data with nulls.
 */
function normalizePropertySpecs(raw = {}, options = {}) {
  const nowYear = options.nowYear || new Date().getUTCFullYear();
  const out = {};

  const sqft = _toPosInt(raw.sqft ?? raw.livingAreaSqFt ?? raw.livingSquareFeet ?? raw.squareFootage ?? raw.squareFeet);
  if (sqft) out.sqft = sqft;

  const beds = _toPosNum(raw.beds ?? raw.bedrooms ?? raw.bedroomCount, 1);
  if (beds) out.beds = beds;

  const baths = _toPosNum(raw.baths ?? raw.bathrooms ?? raw.bathroomCount, 2);
  if (baths) out.baths = baths;

  const stories = _toPosNum(raw.stories ?? raw.storyCount ?? raw.floorCount, 1);
  if (stories) out.stories = stories;

  const garageSpaces = _toPosInt(raw.garageSpaces ?? raw.garageParkingSpaceCount ?? raw.parkingSpaces);
  if (garageSpaces) out.garageSpaces = garageSpaces;

  const buildYear = _toBuildYear(raw.buildYear ?? raw.yearBuilt);
  if (buildYear) out.buildYear = buildYear;

  let lotSqFt = _toPosInt(raw.lotSqFt ?? raw.lotSizeSquareFeet ?? raw.lotSquareFeet ?? raw.lotSize);
  let lotAcres = _toPosNum(raw.lotAcres ?? raw.lotSizeAcres, 2);
  if (!lotAcres && lotSqFt) {
    lotAcres = Math.round((lotSqFt / SQFT_PER_ACRE) * 100) / 100;
  } else if (!lotSqFt && lotAcres) {
    lotSqFt = Math.round(lotAcres * SQFT_PER_ACRE);
  }
  if (lotSqFt) out.lotSqFt = lotSqFt;
  if (lotAcres) out.lotAcres = lotAcres;

  const propertyType = _cleanStr(raw.propertyType);
  if (propertyType) out.propertyType = propertyType;

  const landValue = _toPosInt(raw.landValue);
  if (landValue) out.landValue = landValue;

  const buildingValue = _toPosInt(raw.buildingValue);
  if (buildingValue) out.buildingValue = buildingValue;

  const annualTax = _toPosInt(raw.annualTax ?? raw.taxAmount);
  if (annualTax) out.annualTax = annualTax;

  const taxDelinquentYear = _cleanStr(String(raw.taxDelinquentYear ?? ''));
  if (taxDelinquentYear && /^\d{4}$/.test(taxDelinquentYear)) {
    out.taxDelinquentYear = taxDelinquentYear;
  }

  const salePrice = _toPosInt(raw.salePrice ?? raw.lastSalePrice ?? raw.lastSoldPrice);
  if (salePrice) out.salePrice = salePrice;

  const saleDate = _normalizeSaleDate(raw.saleDate ?? raw.lastSaleDate ?? raw.lastSoldDate);
  if (saleDate) {
    out.saleDate = saleDate;
    const yrs = _computeYearsOwned(saleDate, nowYear);
    if (yrs !== null) out.yearsOwned = yrs;
  } else if (raw.yearsOwned !== undefined && raw.yearsOwned !== null) {
    const yrs = _toNonNegInt(raw.yearsOwned);
    if (yrs !== null) out.yearsOwned = yrs;
  }

  const saleDeedType = _cleanStr(raw.saleDeedType);
  if (saleDeedType) out.saleDeedType = saleDeedType;

  const homesteadStatus = _cleanStr(raw.homesteadStatus);
  if (homesteadStatus) out.homesteadStatus = homesteadStatus;

  if (typeof raw.ownerOccupied === 'boolean') {
    out.ownerOccupied = raw.ownerOccupied;
  }

  const subdivision = _cleanStr(raw.subdivision);
  if (subdivision) out.subdivision = subdivision;

  const schoolDistrict = _cleanStr(String(raw.schoolDistrict ?? ''));
  if (schoolDistrict) out.schoolDistrict = schoolDistrict;

  const avmValue = _toPosInt(raw.avmValue ?? raw.estimatedValue);
  if (avmValue) out.avmValue = avmValue;

  const openMortgageBalance = _toNonNegInt(raw.openMortgageBalance ?? raw.totalOpenLienBalance);
  if (openMortgageBalance !== null) out.openMortgageBalance = openMortgageBalance;

  let estimatedEquity = _toPosInt(raw.estimatedEquity ?? raw.equityCurrentEstimatedBalance);
  const baseVal = avmValue || _toPosInt(raw.homeValue);
  if (!estimatedEquity && baseVal && openMortgageBalance !== null && baseVal > openMortgageBalance) {
    estimatedEquity = baseVal - openMortgageBalance;
  }
  if (estimatedEquity) out.estimatedEquity = estimatedEquity;

  let equityPercent = _toPosNum(raw.equityPercent, 1);
  if (!equityPercent && estimatedEquity && baseVal) {
    equityPercent = Math.min(100, Math.round((estimatedEquity / baseVal) * 1000) / 10);
  }
  if (equityPercent && equityPercent <= 100) out.equityPercent = equityPercent;

  const propertyDetailsSource = _cleanStr(raw.propertyDetailsSource);
  if (propertyDetailsSource) out.propertyDetailsSource = propertyDetailsSource;

  const propertyDetailsEnrichedAt = _cleanStr(raw.propertyDetailsEnrichedAt);
  if (propertyDetailsEnrichedAt) out.propertyDetailsEnrichedAt = propertyDetailsEnrichedAt;

  return out;
}

/**
 * Extract canonical FREE property details from a Hennepin County GIS
 * LAND_PROPERTY/MapServer/1 parcel record.
 */
function extractHennepinParcelSpecs(record = {}, options = {}) {
  const hmstdCode = _cleanStr(record.HMSTD_CD1).toUpperCase();
  const homesteadStatus = hmstdCode === 'H' ? 'Homestead'
    : hmstdCode === 'N' ? 'Non-Homestead'
    : hmstdCode || '';
  const ownerOccupied = hmstdCode === 'H' ? true : (hmstdCode === 'N' ? false : undefined);

  const specs = normalizePropertySpecs({
    buildYear: record.BUILD_YR,
    lotSqFt: record.PARCEL_AREA,
    propertyType: _titleCaseWords(record.PR_TYP_NM1),
    landValue: record.LAND_MV1,
    buildingValue: record.BLDG_MV1,
    annualTax: record.TAX_TOT,
    taxDelinquentYear: record.EARLIEST_DELQ_YR,
    salePrice: record.SALE_PRICE,
    saleDate: record.SALE_DATE,
    saleDeedType: _titleCaseWords(record.SALE_CODE_NAME),
    homesteadStatus,
    ...(ownerOccupied !== undefined ? { ownerOccupied } : {}),
    subdivision: _titleCaseWords(record.ABBREV_ADDN_NM),
    schoolDistrict: _cleanStr(String(record.SCHOOL_DIST_NO ?? '')),
    homeValue: record.MKT_VAL_TOT,
    propertyDetailsSource: 'hennepin_gis',
  }, options);

  return specs;
}

/**
 * Extract canonical FREE property details from a Carver County GIS
 * CC_Public_Parcel_App_Test/MapServer/33 parcel record.
 */
function extractCarverParcelSpecs(record = {}, options = {}) {
  const hmstdRaw = _cleanStr(record.Homestead).toUpperCase();
  const homesteadStatus = hmstdRaw === 'Y' ? 'Homestead'
    : hmstdRaw === 'N' ? 'Non-Homestead'
    : (hmstdRaw || '');
  const ownerOccupied = hmstdRaw === 'Y' ? true : (hmstdRaw === 'N' ? false : undefined);

  // Strip MN tax class prefix e.g. "1A/1B/4BB RESIDENTIAL SINGLE UNIT" -> "Residential Single Unit"
  const useDescRaw = _cleanStr(record.USE1_DESC).replace(/^[0-9A-Z/]+\s+/, '');
  const archRaw = _cleanStr(record.ARCH);
  const storyMatch = archRaw.match(/^(\d+(?:\.\d+)?)\s*story/i);
  const stories = storyMatch ? Number(storyMatch[1]) : undefined;

  const schoolRaw = _cleanStr(String(record.SCHOOL_DST ?? '')).replace(/^0+/, '');
  const lotAcres = record.ACRES_POLY ?? record.ACRES_DEED ?? record.Acres_Net;
  const lotSqFt = record['Shape.STArea()'];

  return normalizePropertySpecs({
    sqft: record.SQ_FT,
    beds: record.BEDROOM,
    ...(stories ? { stories } : {}),
    buildYear: record.YRBLT,
    lotAcres,
    ...(!lotAcres && lotSqFt ? { lotSqFt } : {}),
    propertyType: _titleCaseWords(useDescRaw || archRaw),
    landValue: record.EMV_LAND,
    buildingValue: record.EMV_BLDG,
    annualTax: record.TOTAL_TAX,
    salePrice: record.SALE_PRICE_ACT,
    saleDate: record.SaleDate || record.SARDATE,
    homesteadStatus,
    ...(ownerOccupied !== undefined ? { ownerOccupied } : {}),
    subdivision: _titleCaseWords(record.PLAT_NAME || record.Addition),
    schoolDistrict: schoolRaw,
    homeValue: record.EMV_TOTAL,
    propertyDetailsSource: 'carver_gis',
  }, options);
}

/**
 * Extract canonical FREE property details from a Washington County MN GIS
 * GISViewer/Parcels/MapServer/0 parcel record.
 */
function extractWashingtonParcelSpecs(record = {}, options = {}) {
  const hmstdRaw = _cleanStr(record.HOMESTEAD).toUpperCase();
  const homesteadStatus = hmstdRaw === 'Y' ? 'Homestead'
    : hmstdRaw === 'N' ? 'Non-Homestead'
    : (hmstdRaw || '');
  const ownerOccupied = hmstdRaw === 'Y' ? true : (hmstdRaw === 'N' ? false : undefined);
  const schoolRaw = _cleanStr(String(record.SCHOOL_DST ?? '')).replace(/^ISD0*/i, '');

  return normalizePropertySpecs({
    sqft: record.FIN_SQ_FT,
    buildYear: record.YEAR_BUILT,
    lotAcres: record.Acres_Poly,
    lotSqFt: record.sq_ft_Poly,
    propertyType: _titleCaseWords(record.DWELL_TYPE || record.HOME_STYLE || 'Residential'),
    landValue: record.EMV_LAND,
    buildingValue: record.EMV_BLDG,
    salePrice: record.SALE_VALUE,
    saleDate: record.SALE_DATE,
    homesteadStatus,
    ...(ownerOccupied !== undefined ? { ownerOccupied } : {}),
    subdivision: _titleCaseWords(record.PLAT_NAME),
    schoolDistrict: schoolRaw,
    homeValue: record.EMV_TOTAL,
    propertyDetailsSource: 'washington_gis',
  }, options);
}

/**
 * Extract canonical FREE property details from a Ramsey County MN GIS
 * MapRamseyOperationalLayersAll/MapServer/83 parcel point record.
 */
function extractRamseyParcelSpecs(record = {}, options = {}) {
  const hmstdRaw = _cleanStr(record.HomesteadYN).toUpperCase();
  const homesteadStatus = hmstdRaw === 'Y' ? 'Homestead'
    : hmstdRaw === 'N' ? 'Non-Homestead'
    : _titleCaseWords(record.HomesteadDescription);
  const ownerOccupied = hmstdRaw === 'Y' ? true : (hmstdRaw === 'N' ? false : undefined);
  const useDescRaw = _cleanStr(record.UseType1).replace(/^[0-9A-Z/]+\s+/, '');

  return normalizePropertySpecs({
    sqft: record.LivingAreaSquareFeet,
    beds: record.BedRoom,
    stories: record.Stories,
    buildYear: record.YearBuilt,
    lotAcres: record.ParcelAcresPolygon ?? record.ParcelAcresDeed,
    lotSqFt: record.ParcelSquareFeet,
    propertyType: _titleCaseWords(useDescRaw || record.DwellingType || 'Residential'),
    landValue: record.EMVLand,
    buildingValue: record.EMVBuilding,
    annualTax: record.TotalTax,
    salePrice: record.SalePrice,
    saleDate: record.LastSaleDate,
    homesteadStatus,
    ...(ownerOccupied !== undefined ? { ownerOccupied } : {}),
    subdivision: _titleCaseWords(record.PlatName),
    schoolDistrict: _cleanStr(record.SchoolDistrictName || record.SchoolDistrictNumber),
    homeValue: record.EMVTotal,
    propertyDetailsSource: 'ramsey_gis',
  }, options);
}

/**
 * Extract canonical FREE property details from a Dakota County MN GIS
 * DCGIS_OL_PropertyInformation/MapServer/71 tax parcel record.
 */
function extractDakotaParcelSpecs(record = {}, options = {}) {
  const hmstdRaw = _cleanStr(record.HOMESTEAD).toUpperCase();
  const isHomestead = hmstdRaw.includes('HOMESTEAD') && !hmstdRaw.includes('NON');
  const homesteadStatus = isHomestead ? 'Homestead'
    : hmstdRaw.includes('NON') ? 'Non-Homestead'
    : _titleCaseWords(hmstdRaw);
  const ownerOccupied = isHomestead ? true : (hmstdRaw.includes('NON') ? false : undefined);
  const schoolRaw = _cleanStr(String(record.SCHOOL_DST ?? '')).replace(/^0+/, '');

  return normalizePropertySpecs({
    sqft: record.FNSHD_SF || record.ABOVEGRD_SF,
    beds: record.BEDS,
    baths: record.BATH,
    buildYear: record.YEAR_BUILT ?? record.YRBUILT,
    lotAcres: record.TOTAL_ACRES,
    propertyType: _titleCaseWords(record.DWELL_TYPE || record.USE1_DESC || 'Residential'),
    landValue: record.LANDVAL,
    buildingValue: record.BLDGVAL,
    annualTax: record.TOTAL_TAX,
    salePrice: record.SALE_VALUE,
    saleDate: record.SALE_DATE,
    homesteadStatus,
    ...(ownerOccupied !== undefined ? { ownerOccupied } : {}),
    subdivision: _titleCaseWords(record.Plat),
    schoolDistrict: schoolRaw,
    homeValue: record.TOTALVAL,
    propertyDetailsSource: 'dakota_gis',
  }, options);
}

/**
 * Extract canonical FREE property details from a Scott County MN GIS
 * AGOL/SC_PARCELS_AGOL_WM/MapServer/0 parcel record.
 */
function extractScottParcelSpecs(record = {}, options = {}) {
  const hmstdRaw = _cleanStr(record.HomesteadYesNo).toUpperCase();
  const homesteadStatus = hmstdRaw === 'Y' || hmstdRaw === 'YES' ? 'Homestead'
    : hmstdRaw === 'N' || hmstdRaw === 'NO' ? 'Non-Homestead'
    : '';
  const ownerOccupied = homesteadStatus === 'Homestead' ? true : (homesteadStatus === 'Non-Homestead' ? false : undefined);
  const totalFinishedSqft = (_toPosInt(record.AGLASqFt) || 0) + (_toPosInt(record.BasementFinishedSqft) || 0);
  const classClean = _cleanStr(record.Classification).replace(/^[0-9A-Z/()\s-]+?(?=RESIDENTIAL|SINGLE|MULTI|AG)/i, '');

  return normalizePropertySpecs({
    sqft: totalFinishedSqft || record.AGLASqFt,
    beds: record.NumBedrooms,
    baths: record.NumBathRooms,
    buildYear: record.YearBuilt,
    lotAcres: record.GISAcres ?? record.DeededAcres,
    propertyType: _titleCaseWords(record.ArchitectureDesc || classClean || 'Residential'),
    landValue: record.EMVLand,
    buildingValue: record.EMVImprove,
    salePrice: record.LastSalePrice,
    saleDate: record.LastSaleDate,
    homesteadStatus,
    ...(ownerOccupied !== undefined ? { ownerOccupied } : {}),
    subdivision: _titleCaseWords(record.PlatName),
    schoolDistrict: _cleanStr(record.SchoolDistrict),
    homeValue: record.EMVTotal,
    propertyDetailsSource: 'scott_gis',
  }, options);
}

/**
 * Build concise, human-readable drawer signals from property specs without
 * duplicating existing signal lines.
 */
function formatPropertySpecSignals(specs = {}, context = {}) {
  const lines = [];
  const homeVal = _toPosInt(context.homeValue ?? specs.avmValue);
  const city = _cleanStr(context.city);

  if (homeVal && city) {
    lines.push(`🏡 ${_fmtMoneyShort(homeVal)} home in ${city}`);
  } else if (homeVal) {
    lines.push(`🏡 ${_fmtMoneyShort(homeVal)} assessed property`);
  }

  const interiorParts = [];
  if (specs.sqft) interiorParts.push(`${specs.sqft.toLocaleString('en-US')} sq ft`);
  if (specs.beds || specs.baths) {
    const bb = [
      specs.beds ? `${specs.beds} bd` : null,
      specs.baths ? `${specs.baths} ba` : null,
    ].filter(Boolean).join(' / ');
    if (bb) interiorParts.push(bb);
  }
  if (interiorParts.length) {
    lines.push(`📐 ${interiorParts.join(' · ')}`);
  }

  if (specs.lotAcres && specs.lotSqFt) {
    lines.push(`🌳 ${specs.lotAcres.toFixed(2)}-acre lot (${specs.lotSqFt.toLocaleString('en-US')} sq ft)`);
  } else if (specs.lotSqFt) {
    lines.push(`🌳 ${specs.lotSqFt.toLocaleString('en-US')} sq ft lot`);
  }

  if (specs.buildYear) {
    lines.push(`🏗️ Built ${specs.buildYear}`);
  }

  if (specs.salePrice && specs.saleDate) {
    const yrsText = Number.isFinite(specs.yearsOwned) ? ` · ${specs.yearsOwned} yrs owned` : '';
    lines.push(`📋 Last sold ${_fmtMoneyShort(specs.salePrice)} (${specs.saleDate}${yrsText})`);
  } else if (specs.salePrice) {
    lines.push(`📋 Purchased at ${_fmtMoneyShort(specs.salePrice)}`);
  }

  if (specs.estimatedEquity) {
    const pctText = specs.equityPercent ? ` (${specs.equityPercent}%)` : '';
    lines.push(`🏦 Est. equity ${_fmtMoneyShort(specs.estimatedEquity)}${pctText}`);
  }

  if (specs.annualTax) {
    lines.push(`🏛️ Annual tax $${specs.annualTax.toLocaleString('en-US')}`);
  }

  if (specs.taxDelinquentYear) {
    lines.push(`⚠️ Tax delinquency flagged (${specs.taxDelinquentYear})`);
  }

  return lines;
}

/**
 * Merge newly formatted property signals into an existing signals array while
 * replacing stale lines of the same emoji category and preserving custom notes.
 */
function mergePropertySignals(existingSignals = [], nextSignals = []) {
  const existing = Array.isArray(existingSignals) ? existingSignals.filter(Boolean) : [];
  const incoming = Array.isArray(nextSignals) ? nextSignals.filter(Boolean) : [];
  if (!incoming.length) return existing;

  const managedPrefixes = ['📐 ', '🌳 ', '🏗️ ', '📋 ', '🏦 ', '🏛️ ', '⚠️ Tax delinquency'];
  const incomingPrefixes = new Set(
    incoming
      .map(line => managedPrefixes.find(p => line.startsWith(p)))
      .filter(Boolean)
  );

  const kept = existing.filter(line => {
    const s = String(line);
    if (incoming.includes(s)) return false;
    for (const p of incomingPrefixes) {
      if (s.startsWith(p)) return false;
    }
    return true;
  });

  const merged = [...kept];
  for (const line of incoming) {
    if (!merged.includes(line)) merged.push(line);
  }
  return merged;
}

function hasCorePropertySpecs(lead = {}) {
  return Boolean(_toPosInt(lead.sqft ?? lead.livingAreaSqFt ?? lead.squareFootage));
}

module.exports = {
  SQFT_PER_ACRE,
  PROPERTY_SPEC_FIELDS,
  normalizePropertySpecs,
  extractHennepinParcelSpecs,
  extractCarverParcelSpecs,
  extractWashingtonParcelSpecs,
  extractRamseyParcelSpecs,
  extractDakotaParcelSpecs,
  extractScottParcelSpecs,
  formatPropertySpecSignals,
  mergePropertySignals,
  hasCorePropertySpecs,
};
