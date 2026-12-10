'use strict';

const dns = require('dns').promises;
const { isConfiguredSecret } = require('./lib/env_config');
const {
  normalizePropertySpecs,
  formatPropertySpecSignals,
  mergePropertySignals,
  hasCorePropertySpecs,
} = require('./lib/property_specs');

const APOLLO_URL             = 'https://api.apollo.io/v1/people/match';
const PDL_URL                = 'https://api.peopledatalabs.com/v5/person/enrich';
const BATCHDATA_URL          = 'https://api.batchdata.com/api/v1/property/skip-trace';
const BATCHDATA_PROP_URL     = 'https://api.batchdata.com/api/v1/property/lookup/all-attributes';
const REALESTATEAPI_URL      = 'https://api.realestateapi.com/v2/SkipTrace';
const REALESTATEAPI_PROP_URL = 'https://api.realestateapi.com/v2/PropertyDetail';
const RENTCAST_PROP_URL      = 'https://api.rentcast.io/v1/properties';

const _mxCache = new Map();

async function hasValidMx(email, mxResolver = dns.resolveMx) {
  const clean = cleanStr(email).toLowerCase();
  if (!clean || !clean.includes('@')) return false;
  const domain = clean.split('@')[1].trim();
  if (!domain || !domain.includes('.')) return false;
  if (mxResolver === dns.resolveMx && _mxCache.has(domain)) return _mxCache.get(domain);
  try {
    const recs = await Promise.race([
      mxResolver(domain),
      new Promise((_, rej) => setTimeout(() => rej(new Error('mx_timeout')), 3000)),
    ]);
    const valid = Array.isArray(recs) && recs.length > 0;
    if (mxResolver === dns.resolveMx) _mxCache.set(domain, valid);
    return valid;
  } catch (_) {
    if (mxResolver === dns.resolveMx) _mxCache.set(domain, false);
    return false;
  }
}

const STATE_NAMES = {
  AL:'Alabama', AK:'Alaska', AZ:'Arizona', AR:'Arkansas', CA:'California',
  CO:'Colorado', CT:'Connecticut', DE:'Delaware', FL:'Florida', GA:'Georgia',
  HI:'Hawaii', ID:'Idaho', IL:'Illinois', IN:'Indiana', IA:'Iowa',
  KS:'Kansas', KY:'Kentucky', LA:'Louisiana', ME:'Maine', MD:'Maryland',
  MA:'Massachusetts', MI:'Michigan', MN:'Minnesota', MS:'Mississippi', MO:'Missouri',
  MT:'Montana', NE:'Nebraska', NV:'Nevada', NH:'New Hampshire', NJ:'New Jersey',
  NM:'New Mexico', NY:'New York', NC:'North Carolina', ND:'North Dakota', OH:'Ohio',
  OK:'Oklahoma', OR:'Oregon', PA:'Pennsylvania', RI:'Rhode Island', SC:'South Carolina',
  SD:'South Dakota', TN:'Tennessee', TX:'Texas', UT:'Utah', VT:'Vermont',
  VA:'Virginia', WA:'Washington', WV:'West Virginia', WI:'Wisconsin', WY:'Wyoming',
};

const APOLLO_SKIP_NICHES = new Set(['pro-athletes', 'inheritance', 're-probate']);
const PRIVATE_NICHES     = new Set(['aircraft-owners', 'yacht-owners', 'pro-athletes', 'inheritance', 're-probate', 're-high-equity', 're-expired-fsbo']);

const ORG_KEYWORDS = [
  'llc', 'inc', 'corp', 'ltd', 'llp', 'trust', 'estate', 'associates',
  'holdings', 'partners', 'capital', 'properties', 'group', 'foundation',
  'investments', 'county', 'city of', 'state of', 'bank', 'credit union',
  'hoa', 'apartments', 'condominium', 'cooperative', 'association',
];

function cleanStr(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function isExplicitEntityName(firstName, lastName) {
  const full = `${cleanStr(firstName)} ${cleanStr(lastName)}`.trim().toLowerCase();
  if (!full) return false;
  if (/^c\/o\b|^\d+$|unassigned|unknown|owner\s*unknown/i.test(full)) return true;
  return ORG_KEYWORDS.some(k => new RegExp(`\\b${k}\\b`, 'i').test(full));
}

function isEntityOrJunkName(firstName, lastName) {
  const full = `${cleanStr(firstName)} ${cleanStr(lastName)}`.trim().toLowerCase();
  if (!full || full.length < 3) return true;
  return isExplicitEntityName(firstName, lastName);
}

function isReturnedNameMatch(lead, candidateFirst, candidateLast) {
  const lf = cleanStr(lead.firstName).toLowerCase().replace(/[^a-z]/g, '');
  const ll = cleanStr(lead.lastName).toLowerCase().replace(/[^a-z]/g, '');
  const cf = cleanStr(candidateFirst).toLowerCase().replace(/[^a-z]/g, '');
  const cl = cleanStr(candidateLast).toLowerCase().replace(/[^a-z]/g, '');
  if (!ll || !cl) return false;
  const lastOk = ll === cl || ll.includes(cl) || cl.includes(ll);
  if (!lastOk) return false;
  if (!lf || !cf) return true;
  return lf === cf || lf[0] === cf[0] || lf.includes(cf) || cf.includes(lf);
}

/**
 * Derive vertical tags cleanly while preserving backwards compatibility with
 * Wave 1 Financial Advisor routing and dual-vertical property/probate/HUD leads.
 */
function inferVerticalMeta(lead = {}) {
  const nicheId = cleanStr(lead.nicheId || lead.niche_id).toLowerCase();
  const reNiche = cleanStr(lead.reNicheId).toLowerCase();
  const source  = cleanStr(lead.source).toLowerCase();
  const isGIS   = source.includes('hennepin') || source.includes('carver') ||
                  Boolean(cleanStr(lead.propertyAddress || lead.propertyPid) && Number(lead.homeValue || 0) > 0);
  const isProbate = source.includes('probate') || nicheId === 're-probate';
  const isDev   = nicheId === 're-developers' || source.includes('hud fha multifamily');
  const isPureRE = nicheId.startsWith('re-') && nicheId !== 're-developers';

  let vertical  = cleanStr(lead.vertical);
  let verticals = Array.isArray(lead.verticals) ? lead.verticals.filter(Boolean) : [];
  let derivedReNiche = reNiche;
  let dealSide  = cleanStr(lead.dealSide) || null;

  if (isPureRE) {
    vertical = vertical || 'real_estate';
    if (!verticals.length) verticals = ['real_estate'];
    derivedReNiche = derivedReNiche || nicheId;
    dealSide = dealSide || 'Listing';
  } else if (isGIS) {
    vertical = vertical || 'real_estate';
    verticals = verticals.length ? verticals : ['real_estate', 'financial_advisor'];
    derivedReNiche = derivedReNiche || 're-high-equity';
    dealSide = dealSide || 'Listing';
  } else if (isProbate) {
    vertical = vertical || 'real_estate';
    verticals = verticals.length ? verticals : ['real_estate', 'financial_advisor'];
    derivedReNiche = derivedReNiche || 're-probate';
    dealSide = dealSide || 'Listing';
  } else if (isDev) {
    vertical = vertical || 'real_estate';
    verticals = verticals.length ? verticals : ['real_estate', 'financial_advisor'];
    derivedReNiche = derivedReNiche || 're-developers';
    dealSide = dealSide || 'Listing';
  } else {
    vertical = vertical || 'financial_advisor';
    if (!verticals.length) verticals = [vertical];
  }

  return {
    vertical,
    verticals: [...new Set(verticals)],
    reNicheId: derivedReNiche || null,
    dealSide,
  };
}

async function enrichWithApollo(lead, apiKey) {
  if (!isConfiguredSecret(apiKey)) return { provider: 'apollo', matched: false, skipped: 'APOLLO_API_KEY not configured' };

  const nicheId   = cleanStr(lead.nicheId).toLowerCase();
  const reNicheId = cleanStr(lead.reNicheId).toLowerCase();
  const hasB2BAnchor = Boolean(cleanStr(lead.company) || cleanStr(lead.title) || cleanStr(lead.phone));
  if (APOLLO_SKIP_NICHES.has(nicheId) || APOLLO_SKIP_NICHES.has(reNicheId)) {
    return { provider: 'apollo', matched: false, skipped: `Skipped niche ${reNicheId || nicheId}` };
  }
  // Residential deeds (including dual-tagged henrys + re-high-equity) without a company/title/phone waste Apollo credits
  const isResidentialOnlyDeed =
    ['re-high-equity', 're-expired-fsbo'].includes(nicheId) ||
    ['re-high-equity', 're-expired-fsbo'].includes(reNicheId) ||
    nicheId === 'henrys';
  if (isResidentialOnlyDeed && !hasB2BAnchor) {
    return { provider: 'apollo', matched: false, skipped: 'Residential record lacks B2B anchor for Apollo' };
  }

  const city  = cleanStr(lead.city);
  const state = cleanStr(lead.state);
  const body = {
    first_name: cleanStr(lead.firstName) || undefined,
    last_name:  cleanStr(lead.lastName)  || undefined,
    organization_name: cleanStr(lead.company) || undefined,
    title:      cleanStr(lead.title || lead.specialty) || undefined,
    city:       city || undefined,
    state:      state || undefined,
    location:   city && state ? `${city}, ${state}` : (state || undefined),
    phone_number: cleanStr(lead.phone).replace(/\D/g, '') || undefined,
    reveal_personal_emails: true,
    reveal_phone_number: false,
  };

  const resp = await fetch(APOLLO_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache',
      'X-Api-Key': apiKey,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });

  const data = await resp.json().catch(() => null);
  const person = data?.person;
  if (!resp.ok || !person) {
    const authErr = resp.status === 401 || resp.status === 403;
    return {
      provider: 'apollo',
      matched: false,
      status: resp.status,
      ...(authErr ? { reason: 'apollo_auth_failed' } : {}),
    };
  }
  if (!isReturnedNameMatch(lead, person.first_name, person.last_name)) {
    return { provider: 'apollo', matched: false, rejected: 'name_mismatch' };
  }

  const email = cleanStr(person.personal_emails?.[0] || person.email);
  const phone = cleanStr(person.phone_numbers?.[0]?.sanitized_number || person.phone_numbers?.[0]?.raw_number);
  return {
    provider: 'apollo',
    matched: Boolean(email || phone || person.linkedin_url),
    email: email || '',
    phone: phone || '',
    linkedInUrl: cleanStr(person.linkedin_url),
    title: cleanStr(person.title),
    company: cleanStr(person.organization?.name || person.organization_name),
  };
}

async function enrichWithPDL(lead, apiKey) {
  if (!isConfiguredSecret(apiKey)) return { provider: 'pdl', matched: false, skipped: 'PDL_API_KEY not configured' };

  const params = new URLSearchParams();
  if (cleanStr(lead.firstName)) params.set('first_name', cleanStr(lead.firstName));
  if (cleanStr(lead.lastName))  params.set('last_name',  cleanStr(lead.lastName));
  if (cleanStr(lead.city))      params.set('locality',   cleanStr(lead.city));
  const st = cleanStr(lead.state).toUpperCase();
  if (st) params.set('region', STATE_NAMES[st] || st);
  if (cleanStr(lead.company))     params.set('company', cleanStr(lead.company));
  if (cleanStr(lead.linkedInUrl)) params.set('profile', cleanStr(lead.linkedInUrl));
  if (cleanStr(lead.email))       params.set('email',   cleanStr(lead.email));
  if (cleanStr(lead.phone))       params.set('phone',   cleanStr(lead.phone).replace(/\D/g, ''));

  const hasName = params.has('first_name') && params.has('last_name');
  if (!hasName && !params.has('profile') && !params.has('email')) {
    return { provider: 'pdl', matched: false, skipped: 'insufficient_identity' };
  }

  const nicheId   = cleanStr(lead.nicheId).toLowerCase();
  const reNicheId = cleanStr(lead.reNicheId).toLowerCase();
  const isPrivate = PRIVATE_NICHES.has(nicheId) || PRIVATE_NICHES.has(reNicheId);
  params.set('min_likelihood', isPrivate ? '4' : '6');
  params.set('required', 'emails OR phone_numbers');

  const resp = await fetch(`${PDL_URL}?${params.toString()}`, {
    method: 'GET',
    headers: {
      'Accept': 'application/json',
      'X-Api-Key': apiKey,
    },
    signal: AbortSignal.timeout(12000),
  });

  const payload = await resp.json().catch(() => null);
  const d = payload?.data || payload;
  if (!resp.ok || !d || resp.status === 404) {
    return { provider: 'pdl', matched: false, status: resp.status };
  }
  // When matching without a direct LinkedIn profile slug, require returned name verification
  if (!cleanStr(lead.linkedInUrl) && !isReturnedNameMatch(lead, d.first_name, d.last_name)) {
    return { provider: 'pdl', matched: false, rejected: 'name_mismatch' };
  }

  const phones = Array.isArray(d.phone_numbers) ? d.phone_numbers : [];
  const emails = Array.isArray(d.emails) ? d.emails : [];
  const mobile = phones.find(p => ['mobile', 'personal'].includes(p?.type)) || phones[0];
  const curEmail = emails.find(e => e?.current === true) || emails[0];
  const phoneVal = typeof mobile === 'string' ? mobile : cleanStr(mobile?.number || d.mobile_phone);
  const emailVal = typeof curEmail === 'string' ? curEmail : cleanStr(curEmail?.address || d.personal_emails?.[0] || d.work_email);

  return {
    provider: 'pdl',
    matched: Boolean(emailVal || phoneVal),
    email: emailVal,
    phone: phoneVal,
    linkedInUrl: cleanStr(d.linkedin_url),
    title: cleanStr(d.job_title),
    company: cleanStr(d.job_company_name),
    likelihood: payload?.likelihood || d.likelihood || null,
  };
}

function _inspectSkipTracePhones(phones = [], personMeta = {}) {
  const list = Array.isArray(phones) ? phones.filter(Boolean) : [];
  const personLitigator = Boolean(
    personMeta?.litigator === true ||
    personMeta?.tcpaLitigator === true ||
    personMeta?.isLitigator === true ||
    list.some(p => p.litigator === true || p.tcpaLitigator === true || p.tcpaFlag === true)
  );
  const personDnc = Boolean(
    personMeta?.dnc === true ||
    personMeta?.doNotCall === true ||
    personMeta?.dncFlag === true ||
    personMeta?.isDnc === true
  );
  const safe = list.filter(p =>
    p.dncFlag !== true &&
    p.dnc !== true &&
    p.doNotCall !== true &&
    p.tcpaFlag !== true &&
    p.litigator !== true &&
    p.tcpaLitigator !== true
  );
  const allPhonesDnc = list.length > 0 && safe.length === 0;
  const dnc = personDnc || allPhonesDnc;
  const litigator = personLitigator;
  if (litigator || personDnc) {
    return { phone: '', dnc: true, litigator };
  }
  const mobile = safe.find(p => /mobile|wireless|cell/i.test(String(p.lineType || p.type || '')));
  const chosen = mobile || safe[0];
  const phone = typeof chosen === 'string' ? chosen : cleanStr(chosen?.number || chosen?.phone);
  return { phone, dnc, litigator };
}

function _pickPreferredPhone(phones = []) {
  return _inspectSkipTracePhones(phones).phone;
}

/**
 * Residential property skip-trace fallback via BatchData or RealEstateAPI.
 * Automatically skipped with zero outbound requests until BATCHDATA_API_KEY
 * or REALESTATEAPI_KEY is configured in functions/.env or options.
 */
async function enrichWithSkipTrace(lead, options = {}) {
  const rawBatchDataKey     = cleanStr(options.batchDataKey     ?? process.env.BATCHDATA_API_KEY);
  const rawRealEstateApiKey = cleanStr(options.realEstateApiKey ?? process.env.REALESTATEAPI_KEY);
  const batchDataKey        = isConfiguredSecret(rawBatchDataKey) ? rawBatchDataKey : '';
  const realEstateApiKey    = isConfiguredSecret(rawRealEstateApiKey) ? rawRealEstateApiKey : '';

  if (!batchDataKey && !realEstateApiKey) {
    return { provider: 'skiptrace', matched: false, skipped: 'No skip-trace API key configured' };
  }

  const street = cleanStr(lead.propertyAddress || lead.address);
  const city   = cleanStr(lead.city);
  const state  = cleanStr(lead.state).toUpperCase();
  const zip    = cleanStr(lead.zip);
  if (!street || (!city && !state && !zip)) {
    return { provider: 'skiptrace', matched: false, skipped: 'Missing property address for skip-trace' };
  }

  const firstName = cleanStr(lead.firstName);
  const lastName  = cleanStr(lead.lastName);

  let batchDataMiss = null;
  if (batchDataKey) {
    const reqObj = {
      address: { street, ...(city ? { city } : {}), ...(state ? { state } : {}), ...(zip ? { zip } : {}) },
      ...(firstName || lastName ? { owner: { ...(firstName ? { firstName } : {}), ...(lastName ? { lastName } : {}) } } : {}),
    };
    const resp = await fetch(BATCHDATA_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${batchDataKey}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({ requests: [reqObj] }),
      signal: AbortSignal.timeout(15000),
    });
    const payload = await resp.json().catch(() => null);
    const entry   = payload?.results?.data?.[0];
    const persons = Array.isArray(entry?.persons) ? entry.persons : [];
    if (!resp.ok || !persons.length) {
      batchDataMiss = { provider: 'batchdata', matched: false, status: resp.status };
    } else {
      const matchedPerson = (firstName && lastName)
        ? persons.find(per => isReturnedNameMatch(lead, per.firstName, per.lastName))
        : persons.find(per => !isExplicitEntityName(per.firstName, per.lastName)) || persons[0];
      if (!matchedPerson) {
        batchDataMiss = { provider: 'batchdata', matched: false, rejected: 'name_mismatch' };
      } else {
        const phoneAudit = _inspectSkipTracePhones(
          Array.isArray(matchedPerson.phones) ? matchedPerson.phones : [],
          matchedPerson
        );
        const phone = phoneAudit.phone;
        const email = cleanStr(
          typeof matchedPerson.emails?.[0] === 'string'
            ? matchedPerson.emails[0]
            : matchedPerson.emails?.[0]?.address
        );
        if (phoneAudit.litigator || (phoneAudit.dnc && !phone && !email)) {
          return {
            provider: 'batchdata',
            matched: false,
            dnc: true,
            litigator: phoneAudit.litigator,
            reason: phoneAudit.litigator ? 'tcpa_litigator' : 'federal_dnc',
          };
        }
        if (phone || email) {
          return {
            provider: 'batchdata',
            matched: true,
            firstName: cleanStr(matchedPerson.firstName),
            lastName:  cleanStr(matchedPerson.lastName),
            phone,
            email,
            ...(phoneAudit.dnc ? { dnc: true } : {}),
            ...(phoneAudit.litigator ? { litigator: true } : {}),
          };
        }
        batchDataMiss = { provider: 'batchdata', matched: false, status: resp.status };
      }
    }
    if (!realEstateApiKey) return batchDataMiss;
  }

  const resp = await fetch(REALESTATEAPI_URL, {
    method: 'POST',
    headers: {
      'x-api-key': realEstateApiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      street,
      ...(city ? { city } : {}),
      ...(state ? { state } : {}),
      ...(zip ? { zip } : {}),
      ...(firstName ? { first_name: firstName } : {}),
      ...(lastName ? { last_name: lastName } : {}),
    }),
    signal: AbortSignal.timeout(15000),
  });
  const payload = await resp.json().catch(() => null);
  const d = payload?.data;
  if (!resp.ok || !d) {
    return { provider: 'realestateapi', matched: false, status: resp.status, ...(batchDataMiss ? { fallbackFrom: batchDataMiss } : {}) };
  }
  if (firstName && lastName && d.owner && (d.owner.firstName || d.owner.lastName)) {
    if (!isReturnedNameMatch(lead, d.owner.firstName, d.owner.lastName)) {
      return { provider: 'realestateapi', matched: false, rejected: 'name_mismatch', ...(batchDataMiss ? { fallbackFrom: batchDataMiss } : {}) };
    }
  }
  const phoneAudit = _inspectSkipTracePhones(
    Array.isArray(d.phones) ? d.phones : [],
    { ...(d.owner || {}), dnc: d.dnc, doNotCall: d.doNotCall, litigator: d.litigator, tcpaLitigator: d.tcpaLitigator }
  );
  const phone = phoneAudit.phone;
  const email = cleanStr(typeof d.emails?.[0] === 'string' ? d.emails[0] : d.emails?.[0]?.address);
  if (phoneAudit.litigator || (phoneAudit.dnc && !phone && !email)) {
    return {
      provider: 'realestateapi',
      matched: false,
      dnc: true,
      litigator: phoneAudit.litigator,
      reason: phoneAudit.litigator ? 'tcpa_litigator' : 'federal_dnc',
      ...(batchDataMiss ? { fallbackFrom: batchDataMiss.provider } : {}),
    };
  }
  return {
    provider: 'realestateapi',
    matched: Boolean(phone || email),
    firstName: cleanStr(d.owner?.firstName),
    lastName:  cleanStr(d.owner?.lastName),
    phone,
    email,
    ...(phoneAudit.dnc ? { dnc: true } : {}),
    ...(phoneAudit.litigator ? { litigator: true } : {}),
    ...(batchDataMiss ? { fallbackFrom: batchDataMiss.provider } : {}),
  };
}

function _extractBatchDataPropertySpecs(prop = {}, fallbackHomeValue = null) {
  const bldg  = prop.building  && typeof prop.building  === 'object' ? prop.building  : {};
  const lot   = prop.lot       && typeof prop.lot       === 'object' ? prop.lot       : {};
  const val   = prop.valuation && typeof prop.valuation === 'object' ? prop.valuation : {};
  const lien  = prop.openLien  && typeof prop.openLien  === 'object' ? prop.openLien  : {};
  const tax   = prop.tax       && typeof prop.tax       === 'object' ? prop.tax       : {};
  const intel = prop.intel     && typeof prop.intel     === 'object' ? prop.intel     : {};
  const owner = prop.owner     && typeof prop.owner     === 'object' ? prop.owner     : {};
  const deed  = Array.isArray(prop.deedHistory) && prop.deedHistory[0] ? prop.deedHistory[0] : {};
  const assess = prop.assessment && typeof prop.assessment === 'object' ? prop.assessment : {};

  return normalizePropertySpecs({
    sqft: bldg.totalBuildingAreaSquareFeet ?? bldg.livingAreaSquareFeet ?? bldg.calculatedAreaSquareFeet ?? prop.livingAreaSquareFeet,
    beds: bldg.bedroomCount ?? prop.bedroomCount,
    baths: bldg.bathroomCount ?? bldg.calculatedBathroomCount ?? prop.bathroomCount,
    stories: bldg.storyCount ?? prop.storyCount,
    garageSpaces: bldg.garageParkingSpaceCount ?? prop.garageParkingSpaceCount,
    buildYear: bldg.yearBuilt ?? prop.yearBuilt,
    lotSqFt: lot.lotSizeSquareFeet ?? prop.lotSizeSquareFeet,
    lotAcres: lot.lotSizeAcres ?? prop.lotSizeAcres,
    propertyType: prop.general?.propertyTypeCategory ?? prop.general?.propertyTypeDetail ?? prop.propertyType,
    landValue: assess.landMarketValue ?? assess.assessedLandValue,
    buildingValue: assess.improvementMarketValue ?? assess.assessedImprovementValue,
    annualTax: tax.taxAmount,
    taxDelinquentYear: tax.taxDelinquentYear,
    salePrice: intel.lastSoldPrice ?? deed.salePrice ?? prop.sale?.lastSale?.price,
    saleDate: intel.lastSoldDate ?? deed.saleDate ?? prop.sale?.lastSale?.saleDate,
    saleDeedType: deed.documentType ?? prop.sale?.lastSale?.documentType,
    ownerOccupied: typeof owner.ownerOccupied === 'boolean' ? owner.ownerOccupied : undefined,
    subdivision: prop.legal?.subdivisionName ?? prop.subdivision,
    schoolDistrict: prop.demographics?.schoolDistrict ?? prop.schoolDistrict,
    avmValue: val.estimatedValue ?? prop.estimatedValue,
    estimatedEquity: val.equityCurrentEstimatedBalance ?? prop.estimatedEquity,
    equityPercent: val.equityPercent ?? prop.equityPercent,
    openMortgageBalance: lien.totalOpenLienBalance ?? prop.openMortgageBalance,
    homeValue: fallbackHomeValue,
    propertyDetailsSource: 'batchdata',
  });
}

function _extractRealEstateApiPropertySpecs(d = {}, fallbackHomeValue = null) {
  const info  = d.propertyInfo && typeof d.propertyInfo === 'object' ? d.propertyInfo : {};
  const tax   = d.taxInfo      && typeof d.taxInfo      === 'object' ? d.taxInfo      : {};
  const lot   = d.lotInfo      && typeof d.lotInfo      === 'object' ? d.lotInfo      : {};
  const sale  = Array.isArray(d.saleHistory) && d.saleHistory[0] ? d.saleHistory[0] : {};

  return normalizePropertySpecs({
    sqft: info.livingSquareFeet ?? info.buildingSquareFeet ?? d.squareFeet ?? d.livingSquareFeet,
    beds: info.bedrooms ?? d.bedrooms,
    baths: info.bathrooms ?? d.bathrooms,
    stories: info.stories ?? d.stories,
    garageSpaces: info.parkingSpaces ?? info.garageSpaces ?? d.parkingSpaces,
    buildYear: info.yearBuilt ?? d.yearBuilt,
    lotSqFt: info.lotSquareFeet ?? lot.lotSquareFeet ?? d.lotSquareFeet,
    lotAcres: lot.lotAcres ?? d.lotAcres,
    propertyType: d.propertyType ?? info.propertyUse,
    landValue: tax.landValue ?? d.landValue,
    buildingValue: tax.improvementValue ?? d.improvementValue,
    annualTax: tax.taxAmount ?? d.taxAmount,
    taxDelinquentYear: tax.taxDelinquentYear,
    salePrice: d.lastSalePrice ?? sale.saleAmount,
    saleDate: d.lastSaleDate ?? sale.saleDate,
    saleDeedType: sale.documentType,
    ownerOccupied: typeof d.ownerOccupied === 'boolean' ? d.ownerOccupied : undefined,
    subdivision: lot.subdivision ?? d.subdivision,
    avmValue: d.estimatedValue ?? d.avm,
    estimatedEquity: d.estimatedEquity,
    equityPercent: d.equityPercent,
    openMortgageBalance: d.openMortgageBalance ?? d.estimatedMortgageBalance,
    homeValue: fallbackHomeValue,
    propertyDetailsSource: 'realestateapi',
  });
}

function _extractRentCastPropertySpecs(rec = {}, fallbackHomeValue = null) {
  const features = rec.features && typeof rec.features === 'object' ? rec.features : {};
  let annualTax = null;
  if (rec.propertyTaxes && typeof rec.propertyTaxes === 'object') {
    const years = Object.keys(rec.propertyTaxes).sort().reverse();
    if (years.length && rec.propertyTaxes[years[0]]?.total) {
      annualTax = rec.propertyTaxes[years[0]].total;
    }
  }
  let landValue = null;
  let buildingValue = null;
  if (rec.taxAssessments && typeof rec.taxAssessments === 'object') {
    const years = Object.keys(rec.taxAssessments).sort().reverse();
    if (years.length) {
      landValue = rec.taxAssessments[years[0]]?.land ?? null;
      buildingValue = rec.taxAssessments[years[0]]?.improvements ?? null;
    }
  }

  return normalizePropertySpecs({
    sqft: rec.squareFootage,
    beds: rec.bedrooms,
    baths: rec.bathrooms,
    stories: features.floorCount,
    garageSpaces: features.garageSpaces,
    buildYear: rec.yearBuilt,
    lotSqFt: rec.lotSize,
    propertyType: rec.propertyType,
    landValue,
    buildingValue,
    annualTax,
    salePrice: rec.lastSalePrice,
    saleDate: rec.lastSaleDate,
    ownerOccupied: typeof rec.ownerOccupied === 'boolean' ? rec.ownerOccupied : undefined,
    subdivision: rec.subdivision,
    homeValue: fallbackHomeValue,
    propertyDetailsSource: 'rentcast',
  });
}

/**
 * Property-attributes enrichment waterfall (living sq ft, beds, baths, lot size,
 * year built, equity, open mortgage, annual tax) via:
 *   BatchData Property Lookup -> RealEstateAPI PropertyDetail -> RentCast.
 * Automatically skipped with zero outbound requests when no provider key is
 * configured or when the lead has no street address.
 */
async function enrichPropertyDetails(lead, options = {}) {
  const rawBatchDataKey     = cleanStr(options.batchDataKey     ?? process.env.BATCHDATA_API_KEY);
  const rawRealEstateApiKey = cleanStr(options.realEstateApiKey ?? process.env.REALESTATEAPI_KEY);
  const rawRentCastKey      = cleanStr(options.rentCastKey      ?? process.env.RENTCAST_API_KEY);
  const batchDataKey        = isConfiguredSecret(rawBatchDataKey) ? rawBatchDataKey : '';
  const realEstateApiKey    = isConfiguredSecret(rawRealEstateApiKey) ? rawRealEstateApiKey : '';
  const rentCastKey         = isConfiguredSecret(rawRentCastKey) ? rawRentCastKey : '';

  if (!batchDataKey && !realEstateApiKey && !rentCastKey) {
    return { provider: 'property_details', matched: false, skipped: 'No property details API key configured', specs: {} };
  }

  const street = cleanStr(lead.propertyAddress || lead.address);
  const city   = cleanStr(lead.city);
  const state  = cleanStr(lead.state).toUpperCase();
  const zip    = cleanStr(lead.zip);
  if (!street || (!city && !state && !zip)) {
    return { provider: 'property_details', matched: false, skipped: 'Missing property address for property lookup', specs: {} };
  }

  const misses = [];

  if (batchDataKey) {
    const resp = await fetch(BATCHDATA_PROP_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${batchDataKey}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({
        requests: [{
          address: { street, ...(city ? { city } : {}), ...(state ? { state } : {}), ...(zip ? { zip } : {}) },
        }],
      }),
      signal: AbortSignal.timeout(15000),
    });
    const payload = await resp.json().catch(() => null);
    const prop = payload?.results?.properties?.[0] || payload?.results?.data?.[0] || null;
    if (resp.ok && prop) {
      const specs = _extractBatchDataPropertySpecs(prop, lead.homeValue);
      if (Object.keys(specs).some(k => k !== 'propertyDetailsSource')) {
        return { provider: 'batchdata_property', matched: true, specs };
      }
    }
    misses.push({ provider: 'batchdata_property', status: resp.status });
  }

  if (realEstateApiKey) {
    const resp = await fetch(REALESTATEAPI_PROP_URL, {
      method: 'POST',
      headers: {
        'x-api-key': realEstateApiKey,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({
        address: [street, city, [state, zip].filter(Boolean).join(' ')].filter(Boolean).join(', '),
      }),
      signal: AbortSignal.timeout(15000),
    });
    const payload = await resp.json().catch(() => null);
    const d = payload?.data || null;
    if (resp.ok && d) {
      const specs = _extractRealEstateApiPropertySpecs(d, lead.homeValue);
      if (Object.keys(specs).some(k => k !== 'propertyDetailsSource')) {
        return {
          provider: 'realestateapi_property',
          matched: true,
          specs,
          ...(misses.length ? { fallbackFrom: misses.map(m => m.provider).join(',') } : {}),
        };
      }
    }
    misses.push({ provider: 'realestateapi_property', status: resp.status });
  }

  if (rentCastKey) {
    const fullAddr = [street, city, [state, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    const qs = new URLSearchParams({ address: fullAddr });
    const resp = await fetch(`${RENTCAST_PROP_URL}?${qs.toString()}`, {
      method: 'GET',
      headers: {
        'X-Api-Key': rentCastKey,
        'Accept': 'application/json',
      },
      signal: AbortSignal.timeout(15000),
    });
    const payload = await resp.json().catch(() => null);
    const rec = Array.isArray(payload) ? payload[0] : (payload && typeof payload === 'object' && !payload.error ? payload : null);
    if (resp.ok && rec) {
      const specs = _extractRentCastPropertySpecs(rec, lead.homeValue);
      if (Object.keys(specs).some(k => k !== 'propertyDetailsSource')) {
        return {
          provider: 'rentcast_property',
          matched: true,
          specs,
          ...(misses.length ? { fallbackFrom: misses.map(m => m.provider).join(',') } : {}),
        };
      }
    }
    misses.push({ provider: 'rentcast_property', status: resp.status });
  }

  return {
    provider: misses.length ? misses[misses.length - 1].provider : 'property_details',
    matched: false,
    status: misses.length ? misses[misses.length - 1].status : null,
    specs: {},
  };
}

/**
 * Enrich a single lead record with Apollo.io + People Data Labs + residential Skip-Trace
 * + optional Property Details (living sq ft, beds, baths, lot size, equity).
 * Runs in credit-preserving order: Apollo first (when B2B signal exists),
 * then PDL, then residential skip-trace if property address exists and contact fields remain missing,
 * and property details when `options.includePropertyDetails` is enabled and `sqft` is missing.
 * Supports address-only deeds (e.g. Carver County GIS) via skip-trace even when owner name is blank.
 */
async function enrichLeadRecord(lead, options = {}) {
  const apolloKey        = options.apolloKey        ?? process.env.APOLLO_API_KEY    ?? '';
  const pdlKey           = options.pdlKey           ?? process.env.PDL_API_KEY       ?? '';
  const batchDataKey     = options.batchDataKey     ?? process.env.BATCHDATA_API_KEY ?? '';
  const realEstateApiKey = options.realEstateApiKey ?? process.env.REALESTATEAPI_KEY ?? '';
  const rentCastKey      = options.rentCastKey      ?? process.env.RENTCAST_API_KEY  ?? '';
  const dryRun           = Boolean(options.dryRun);
  const includePropertyDetails = Boolean(options.includePropertyDetails || options.forcePropertyDetails);

  if (isExplicitEntityName(lead.firstName, lead.lastName)) {
    return { updated: false, skipped: 'entity_or_invalid_name', fields: {}, providers: [] };
  }

  const hasAddressAnchor = Boolean(cleanStr(lead.propertyAddress || lead.address) && (cleanStr(lead.city) || cleanStr(lead.state) || cleanStr(lead.zip)));
  const hasPersonName    = Boolean(cleanStr(lead.firstName) && cleanStr(lead.lastName));
  if (!hasPersonName && !cleanStr(lead.linkedInUrl) && !hasAddressAnchor) {
    return { updated: false, skipped: 'entity_or_invalid_name', fields: {}, providers: [] };
  }

  if (dryRun) {
    return {
      updated: false,
      dryRun: true,
      hasApolloKey: isConfiguredSecret(apolloKey),
      hasPdlKey: isConfiguredSecret(pdlKey),
      hasSkipTraceKey: isConfiguredSecret(batchDataKey) || isConfiguredSecret(realEstateApiKey),
      hasPropertyDetailsKey: isConfiguredSecret(batchDataKey) || isConfiguredSecret(realEstateApiKey) || isConfiguredSecret(rentCastKey),
      fields: {},
      providers: [],
    };
  }

  const fields = {
    firstName: cleanStr(lead.firstName),
    lastName: cleanStr(lead.lastName),
    email: cleanStr(lead.email),
    phone: cleanStr(lead.phone),
    linkedInUrl: cleanStr(lead.linkedInUrl),
    title: cleanStr(lead.title),
    company: cleanStr(lead.company),
  };
  const providers = [];

  if (hasPersonName && (!fields.email || !fields.linkedInUrl)) {
    const apRes = await enrichWithApollo({ ...lead, ...fields }, apolloKey).catch(err => ({
      provider: 'apollo', matched: false, error: err.message,
    }));
    providers.push(apRes);
    if (apRes.matched) {
      if (!fields.email && apRes.email) fields.email = apRes.email;
      if (!fields.phone && apRes.phone) fields.phone = apRes.phone;
      if (!fields.linkedInUrl && apRes.linkedInUrl) fields.linkedInUrl = apRes.linkedInUrl;
      if (!fields.title && apRes.title) fields.title = apRes.title;
      if (!fields.company && apRes.company) fields.company = apRes.company;
    }
  }

  if ((hasPersonName || fields.linkedInUrl || fields.email) && (!fields.email || !fields.phone)) {
    const pdlRes = await enrichWithPDL({ ...lead, ...fields }, pdlKey).catch(err => ({
      provider: 'pdl', matched: false, error: err.message,
    }));
    providers.push(pdlRes);
    if (pdlRes.matched) {
      if (!fields.email && pdlRes.email) fields.email = pdlRes.email;
      if (!fields.phone && pdlRes.phone) fields.phone = pdlRes.phone;
      if (!fields.linkedInUrl && pdlRes.linkedInUrl) fields.linkedInUrl = pdlRes.linkedInUrl;
      if (!fields.title && pdlRes.title) fields.title = pdlRes.title;
      if (!fields.company && pdlRes.company) fields.company = pdlRes.company;
    }
  }

  if ((!fields.phone || !fields.email) && hasAddressAnchor) {
    const stRes = await enrichWithSkipTrace({ ...lead, ...fields }, { batchDataKey, realEstateApiKey }).catch(err => ({
      provider: 'skiptrace', matched: false, error: err.message,
    }));
    providers.push(stRes);
    if (stRes.matched) {
      if (!fields.firstName && stRes.firstName) fields.firstName = stRes.firstName;
      if (!fields.lastName && stRes.lastName) fields.lastName = stRes.lastName;
      if (!fields.phone && stRes.phone) fields.phone = stRes.phone;
      if (!fields.email && stRes.email) fields.email = stRes.email;
    }
  }

  let propertySpecsPatch = {};
  if (includePropertyDetails && hasAddressAnchor && (!hasCorePropertySpecs(lead) || options.forcePropertyDetails)) {
    const propRes = await enrichPropertyDetails({ ...lead, ...fields }, {
      batchDataKey,
      realEstateApiKey,
      rentCastKey,
    }).catch(err => ({
      provider: 'property_details', matched: false, error: err.message, specs: {},
    }));
    providers.push(propRes);
    if (propRes.matched && propRes.specs && Object.keys(propRes.specs).length) {
      propertySpecsPatch = {
        ...propRes.specs,
        propertyDetailsEnrichedAt: new Date().toISOString(),
      };
      Object.assign(fields, propertySpecsPatch);
    }
  }

  // Drop newly discovered emails whose domain fails DNS MX validation
  const origEmail = cleanStr(lead.email);
  if (fields.email && fields.email !== origEmail && !options.skipMx) {
    const mxOk = await hasValidMx(fields.email, options.mxResolver);
    if (!mxOk) {
      fields.email = origEmail;
    }
  }

  const contactChanged =
    fields.email !== origEmail ||
    fields.phone !== cleanStr(lead.phone) ||
    fields.linkedInUrl !== cleanStr(lead.linkedInUrl) ||
    fields.firstName !== cleanStr(lead.firstName) ||
    fields.lastName !== cleanStr(lead.lastName);
  const propertyChanged = Object.keys(propertySpecsPatch).length > 0;
  const changed = contactChanged || propertyChanged;

  const now = new Date().toISOString();
  const matchedSources = providers.filter(p => p.matched).map(p => p.provider);
  const refreshedSignals = propertyChanged
    ? mergePropertySignals(
        lead.signals,
        formatPropertySpecSignals(propertySpecsPatch, { homeValue: lead.homeValue, city: lead.city })
      )
    : null;

  const patch = {
    ...(fields.firstName && !cleanStr(lead.firstName) ? { firstName: fields.firstName } : {}),
    ...(fields.lastName && !cleanStr(lead.lastName) ? { lastName: fields.lastName } : {}),
    ...(fields.email ? { email: fields.email } : {}),
    ...(fields.phone ? { phone: fields.phone } : {}),
    ...(fields.linkedInUrl ? { linkedInUrl: fields.linkedInUrl } : {}),
    ...(fields.title ? { title: fields.title } : {}),
    ...(fields.company ? { company: fields.company } : {}),
    ...(propertyChanged ? propertySpecsPatch : {}),
    ...(refreshedSignals ? { signals: refreshedSignals } : {}),
    ...(changed ? {
      enrichmentStatus: (fields.email || fields.phone) ? 'enriched' : (lead.enrichmentStatus || 'enriched'),
      enrichedAt: now,
      enrichmentSources: [...new Set([...(lead.enrichmentSources || []), ...matchedSources])],
      'enrichment.personalEmail': fields.email || lead.enrichment?.personalEmail || null,
      'enrichment.personalPhone': fields.phone || lead.enrichment?.personalPhone || null,
      'enrichment.contactConfidence': (fields.email && fields.phone) ? 'high' : ((fields.email || fields.phone) ? 'medium' : null),
      'enrichment.enrichedAt': now,
      'enrichment.enrichmentSources': [...new Set([...(lead.enrichmentSources || []), ...matchedSources])],
      updatedAt: now,
    } : {}),
  };

  return { updated: changed, fields, patch, providers };
}

module.exports = {
  inferVerticalMeta,
  enrichWithApollo,
  enrichWithPDL,
  enrichWithSkipTrace,
  enrichPropertyDetails,
  enrichLeadRecord,
  hasValidMx,
  isExplicitEntityName,
  isEntityOrJunkName,
  isReturnedNameMatch,
};
