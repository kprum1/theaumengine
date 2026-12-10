'use strict';

const assert = require('assert');
const path = require('path');

const ADM_DIR = process.env.ADM_DIR || path.resolve(__dirname, '../..');
const {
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
} = require(path.join(ADM_DIR, 'functions/lib/property_specs'));
const {
  enrichPropertyDetails,
  enrichLeadRecord,
} = require(path.join(ADM_DIR, 'functions/enrichment'));
const { enrichLead } = require(path.join(ADM_DIR, 'functions/lib/service_handlers'));
const { normalizeLeadPayload } = require(path.join(ADM_DIR, 'functions/crm'));
const { extractDealFromNotesWithGemini } = require(path.join(ADM_DIR, 'functions/google_stack'));
const { createFirestoreRepository } = require(path.join(ADM_DIR, 'functions/lib/firestore_repository'));
const { getIntegrationReadinessReport } = require(path.join(ADM_DIR, 'functions/lib/env_config'));

async function testPropertySpecsNormalizationAndGis() {
  const gisRecord = {
    PID: '2311723410012',
    MKT_VAL_TOT: 6720000,
    LAND_MV1: 2400000,
    BLDG_MV1: 4320000,
    TAX_TOT: 68540.4,
    EARLIEST_DELQ_YR: '2025',
    SALE_PRICE: 3100000,
    SALE_DATE: '201806',
    SALE_CODE_NAME: 'WARRANTY DEED',
    BUILD_YR: '2004',
    PARCEL_AREA: 79279.2,
    HMSTD_CD1: 'H',
    PR_TYP_NM1: 'RESIDENTIAL',
    SCHOOL_DIST_NO: '276',
    ABBREV_ADDN_NM: 'LINWOOD POINT ADDN',
  };

  const specs = extractHennepinParcelSpecs(gisRecord, { nowYear: 2026 });
  assert.strictEqual(specs.buildYear, 2004);
  assert.strictEqual(specs.lotSqFt, 79279);
  assert.strictEqual(specs.lotAcres, 1.82);
  assert.strictEqual(specs.landValue, 2400000);
  assert.strictEqual(specs.buildingValue, 4320000);
  assert.strictEqual(specs.annualTax, 68540);
  assert.strictEqual(specs.taxDelinquentYear, '2025');
  assert.strictEqual(specs.salePrice, 3100000);
  assert.strictEqual(specs.saleDate, '2018-06');
  assert.strictEqual(specs.yearsOwned, 8);
  assert.strictEqual(specs.saleDeedType, 'Warranty Deed');
  assert.strictEqual(specs.homesteadStatus, 'Homestead');
  assert.strictEqual(specs.ownerOccupied, true);
  assert.strictEqual(specs.subdivision, 'Linwood Point Addn');
  assert.strictEqual(specs.schoolDistrict, '276');
  assert.strictEqual(specs.propertyDetailsSource, 'hennepin_gis');

  const derived = normalizePropertySpecs({
    livingSquareFeet: '5,420',
    bedrooms: '5',
    bathrooms: '4.5',
    avmValue: 6720000,
    openMortgageBalance: 1920000,
  });
  assert.strictEqual(derived.sqft, 5420);
  assert.strictEqual(derived.beds, 5);
  assert.strictEqual(derived.baths, 4.5);
  assert.strictEqual(derived.estimatedEquity, 4800000);
  assert.strictEqual(derived.equityPercent, 71.4);
  assert.strictEqual(hasCorePropertySpecs(derived), true);
  assert.strictEqual(hasCorePropertySpecs(specs), false);

  const sigs = formatPropertySpecSignals({ ...specs, ...derived }, { homeValue: 6720000, city: 'Excelsior' });
  assert.ok(sigs.some(s => s.includes('5,420 sq ft · 5 bd / 4.5 ba')));
  assert.ok(sigs.some(s => s.includes('1.82-acre lot')));
  assert.ok(sigs.some(s => s.includes('Last sold $3.10M (2018-06 · 8 yrs owned)')));
  assert.ok(sigs.some(s => s.includes('Est. equity $4.80M (71.4%)')));
  assert.ok(sigs.some(s => s.includes('Tax delinquency flagged (2025)')));

  const merged = mergePropertySignals(['💎 Custom advisor signal', '🏗️ Built 1990'], sigs);
  assert.ok(merged.includes('💎 Custom advisor signal'), 'Custom signals must be preserved');
  assert.ok(!merged.includes('🏗️ Built 1990'), 'Stale managed buildYear signal should be replaced');
  assert.ok(merged.includes('🏗️ Built 2004'));

  // Carver County GIS Layer 33 extractor (includes free SQ_FT, BEDROOM, stories, YRBLT, tax, sale)
  const carverSpecs = extractCarverParcelSpecs({
    PID: '252990180',
    SQ_FT: 3207,
    BEDROOM: 5,
    YRBLT: 2018,
    ARCH: '2 Story Frame',
    ACRES_POLY: 0.35,
    EMV_LAND: 357500,
    EMV_BLDG: 1012200,
    EMV_TOTAL: 1369700,
    TOTAL_TAX: 16528,
    SALE_PRICE_ACT: 325000,
    SaleDate: '12/29/2017',
    Homestead: 'Y',
    USE1_DESC: '1A/1B/4BB RESIDENTIAL SINGLE UNIT',
    PLAT_NAME: 'FOXWOOD',
    SCHOOL_DST: '0112  ',
  }, { nowYear: 2026 });
  assert.strictEqual(carverSpecs.sqft, 3207);
  assert.strictEqual(carverSpecs.beds, 5);
  assert.strictEqual(carverSpecs.stories, 2);
  assert.strictEqual(carverSpecs.buildYear, 2018);
  assert.strictEqual(carverSpecs.lotAcres, 0.35);
  assert.strictEqual(carverSpecs.annualTax, 16528);
  assert.strictEqual(carverSpecs.saleDate, '2017-12-29');
  assert.strictEqual(carverSpecs.yearsOwned, 9);
  assert.strictEqual(carverSpecs.propertyType, 'Residential Single Unit');
  assert.strictEqual(carverSpecs.subdivision, 'Foxwood');
  assert.strictEqual(carverSpecs.schoolDistrict, '112');
  assert.strictEqual(carverSpecs.homesteadStatus, 'Homestead');

  // Washington, Ramsey, Dakota & Scott County MN GIS extractors (with ArcGIS epoch-ms sale dates)
  const washSpecs = extractWashingtonParcelSpecs({
    FIN_SQ_FT: 3940,
    YEAR_BUILT: 2010,
    Acres_Poly: 1.5,
    EMV_LAND: 385000,
    EMV_BLDG: 740000,
    EMV_TOTAL: 1125000,
    SALE_VALUE: 950000,
    SALE_DATE: 1524700800000,
    HOMESTEAD: 'Y',
    PLAT_NAME: 'EAGLES WATCH',
    SCHOOL_DST: 'ISD200',
  }, { nowYear: 2026 });
  assert.strictEqual(washSpecs.sqft, 3940);
  assert.strictEqual(washSpecs.buildYear, 2010);
  assert.strictEqual(washSpecs.saleDate, '2018-04-26');
  assert.strictEqual(washSpecs.yearsOwned, 8);
  assert.strictEqual(washSpecs.schoolDistrict, '200');
  assert.strictEqual(washSpecs.propertyDetailsSource, 'washington_gis');

  const ramSpecs = extractRamseyParcelSpecs({
    LivingAreaSquareFeet: 4829,
    BedRoom: 4,
    Stories: 1,
    YearBuilt: 1957,
    ParcelAcresPolygon: 2.8635,
    EMVLand: 326200,
    EMVBuilding: 778400,
    EMVTotal: 1104600,
    SalePrice: 1150000,
    LastSaleDate: 1721347200000,
    HomesteadYN: 'Y',
    UseType1: '1A/1B/4BB RESIDENTIAL SINGLE UNIT',
    SchoolDistrictName: 'White Bear Lake School District',
  }, { nowYear: 2026 });
  assert.strictEqual(ramSpecs.sqft, 4829);
  assert.strictEqual(ramSpecs.beds, 4);
  assert.strictEqual(ramSpecs.saleDate, '2024-07-19');
  assert.strictEqual(ramSpecs.yearsOwned, 2);
  assert.strictEqual(ramSpecs.propertyDetailsSource, 'ramsey_gis');

  const dakSpecs = extractDakotaParcelSpecs({
    FNSHD_SF: 5532,
    BEDS: 4,
    BATH: 3.5,
    YEAR_BUILT: 1994,
    TOTAL_ACRES: 0.68,
    LANDVAL: 237400,
    BLDGVAL: 1023700,
    TOTALVAL: 1261100,
    TOTAL_TAX: 13226,
    HOMESTEAD: 'FULL HOMESTEAD',
    USE1_DESC: 'RESIDENTIAL',
    Plat: 'VICTORIA HIGHLANDS 1ST ADDITION',
    SCHOOL_DST: '197',
  }, { nowYear: 2026 });
  assert.strictEqual(dakSpecs.sqft, 5532);
  assert.strictEqual(dakSpecs.beds, 4);
  assert.strictEqual(dakSpecs.baths, 3.5);
  assert.strictEqual(dakSpecs.annualTax, 13226);
  assert.strictEqual(dakSpecs.ownerOccupied, true);
  assert.strictEqual(dakSpecs.propertyDetailsSource, 'dakota_gis');

  const scottSpecs = extractScottParcelSpecs({
    AGLASqFt: 3549,
    BasementFinishedSqft: 1580,
    NumBedrooms: 4,
    NumBathRooms: 3.5,
    YearBuilt: 2004,
    GISAcres: 2.82,
    EMVLand: 297200,
    EMVImprove: 758700,
    EMVTotal: 1055900,
    LastSalePrice: 1025000,
    LastSaleDate: '05/22/2026',
    HomesteadYesNo: 'Y',
    Classification: '201 1A/4BB(1) RESIDENTIAL SINGLE UNIT',
    PlatName: 'GREY FOX ESTATES 3RD ADDN',
    SchoolDistrict: 'ISD 0719 PRIOR LAKE',
  }, { nowYear: 2026 });
  assert.strictEqual(scottSpecs.sqft, 5129);
  assert.strictEqual(scottSpecs.beds, 4);
  assert.strictEqual(scottSpecs.baths, 3.5);
  assert.strictEqual(scottSpecs.saleDate, '2026-05-22');
  assert.strictEqual(scottSpecs.propertyDetailsSource, 'scott_gis');
  assert.strictEqual(carverSpecs.ownerOccupied, true);
  assert.strictEqual(carverSpecs.propertyDetailsSource, 'carver_gis');

  console.log('PASS: property_specs normalization, Hennepin & Carver GIS extractors & signal merging');
}

async function testPropertyDetailsWaterfall() {
  const origFetch = global.fetch;
  let fetchCalls = 0;

  try {
    // 1. Placeholder / empty keys perform zero outbound fetch calls
    global.fetch = async () => { fetchCalls++; throw new Error('Should not call fetch'); };
    const skipped = await enrichPropertyDetails({
      propertyAddress: '20700 Linwood Rd',
      city: 'Excelsior',
      state: 'MN',
      zip: '55331',
    }, {
      batchDataKey: 'REPLACE_ME',
      realEstateApiKey: '',
      rentCastKey: 'placeholder',
    });
    assert.strictEqual(skipped.matched, false);
    assert.strictEqual(fetchCalls, 0);

    // 2. BatchData primary success
    const urls = [];
    global.fetch = async (url) => {
      urls.push(String(url));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: {
            properties: [{
              building: {
                livingAreaSquareFeet: 6150,
                bedroomCount: 5,
                bathroomCount: 5.5,
                storyCount: 2,
                garageParkingSpaceCount: 4,
                yearBuilt: 2008,
              },
              lot: { lotSizeSquareFeet: 87120, lotSizeAcres: 2.0 },
              valuation: { estimatedValue: 6720000, equityCurrentEstimatedBalance: 5100000, equityPercent: 75.9 },
              openLien: { totalOpenLienBalance: 1620000 },
              tax: { taxAmount: 71200 },
              owner: { ownerOccupied: true },
            }],
          },
        }),
      };
    };
    const bdRes = await enrichPropertyDetails({
      propertyAddress: '20700 Linwood Rd',
      city: 'Excelsior',
      state: 'MN',
      zip: '55331',
      homeValue: 6720000,
    }, { batchDataKey: 'bd-live-key' });
    assert.strictEqual(bdRes.matched, true);
    assert.strictEqual(bdRes.provider, 'batchdata_property');
    assert.strictEqual(bdRes.specs.sqft, 6150);
    assert.strictEqual(bdRes.specs.beds, 5);
    assert.strictEqual(bdRes.specs.baths, 5.5);
    assert.strictEqual(bdRes.specs.garageSpaces, 4);
    assert.strictEqual(bdRes.specs.estimatedEquity, 5100000);
    assert.ok(urls[0].includes('batchdata.com/api/v1/property/lookup/all-attributes'));

    // 3. BatchData miss -> RealEstateAPI miss -> RentCast fallback
    const fallbackUrls = [];
    global.fetch = async (url) => {
      const u = String(url);
      fallbackUrls.push(u);
      if (u.includes('batchdata.com')) return { ok: false, status: 404, json: async () => ({}) };
      if (u.includes('realestateapi.com')) return { ok: true, status: 200, json: async () => ({ data: {} }) };
      if (u.includes('rentcast.io')) {
        return {
          ok: true,
          status: 200,
          json: async () => ([{
            squareFootage: 4890,
            bedrooms: 4,
            bathrooms: 4,
            lotSize: 43560,
            yearBuilt: 2012,
            propertyType: 'Single Family',
            lastSalePrice: 2450000,
            lastSaleDate: '2021-05-14T00:00:00.000Z',
            ownerOccupied: true,
            subdivision: 'Deephaven Estates',
            features: { floorCount: 2, garageSpaces: 3 },
            propertyTaxes: { '2025': { total: 42300 } },
            taxAssessments: { '2025': { land: 1200000, improvements: 2600000 } },
          }]),
        };
      }
      throw new Error(`Unexpected URL ${u}`);
    };
    const rcRes = await enrichPropertyDetails({
      propertyAddress: '19090 Minnetonka Blvd',
      city: 'Deephaven',
      state: 'MN',
      zip: '55391',
    }, {
      batchDataKey: 'bd-live',
      realEstateApiKey: 're-live',
      rentCastKey: 'rc-live',
    });
    assert.strictEqual(rcRes.matched, true);
    assert.strictEqual(rcRes.provider, 'rentcast_property');
    assert.strictEqual(rcRes.fallbackFrom, 'batchdata_property,realestateapi_property');
    assert.strictEqual(fallbackUrls.length, 3);
    assert.strictEqual(rcRes.specs.sqft, 4890);
    assert.strictEqual(rcRes.specs.beds, 4);
    assert.strictEqual(rcRes.specs.baths, 4);
    assert.strictEqual(rcRes.specs.lotAcres, 1);
    assert.strictEqual(rcRes.specs.annualTax, 42300);
    assert.strictEqual(rcRes.specs.landValue, 1200000);
    assert.strictEqual(rcRes.specs.buildingValue, 2600000);
    assert.strictEqual(rcRes.specs.saleDate, '2021-05-14');

    // 4. enrichLeadRecord with includePropertyDetails merges specs & refreshes signals; skips when sqft already cached
    let propFetchCount = 0;
    global.fetch = async (url) => {
      if (String(url).includes('rentcast.io')) {
        propFetchCount++;
        return {
          ok: true,
          status: 200,
          json: async () => ([{ squareFootage: 5200, bedrooms: 5, bathrooms: 4.5, yearBuilt: 2006, lotSize: 65340 }]),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const rec = await enrichLeadRecord({
      firstName: 'Stephen',
      lastName: 'Olmsted',
      email: 'stephen@example.org',
      phone: '9528883000',
      propertyAddress: '20700 Linwood Rd',
      city: 'Excelsior',
      state: 'MN',
      zip: '55331',
      homeValue: 6720000,
      signals: ['💎 Existing signal'],
    }, {
      rentCastKey: 'rc-live',
      includePropertyDetails: true,
      skipMx: true,
    });
    assert.strictEqual(rec.updated, true);
    assert.strictEqual(propFetchCount, 1);
    assert.strictEqual(rec.patch.sqft, 5200);
    assert.strictEqual(rec.patch.beds, 5);
    assert.strictEqual(rec.patch.lotAcres, 1.5);
    assert.ok(rec.patch.signals.includes('💎 Existing signal'));
    assert.ok(rec.patch.signals.some(s => s.includes('5,200 sq ft')));

    // Cached sqft skips paid lookup
    const cachedRec = await enrichLeadRecord({
      firstName: 'Stephen',
      lastName: 'Olmsted',
      email: 'stephen@example.org',
      phone: '9528883000',
      propertyAddress: '20700 Linwood Rd',
      city: 'Excelsior',
      state: 'MN',
      sqft: 5200,
    }, {
      rentCastKey: 'rc-live',
      includePropertyDetails: true,
    });
    assert.strictEqual(cachedRec.updated, false);
    assert.strictEqual(propFetchCount, 1, 'Should not re-fetch property specs when sqft is already cached');

    console.log('PASS: enrichPropertyDetails waterfall (BatchData -> RealEstateAPI -> RentCast) & credit-safe caching');
  } finally {
    global.fetch = origFetch;
  }
}

async function testServiceHandlerCrmGeminiAndSearchProjection() {
  const origFetch = global.fetch;
  try {
    // 1. service_handlers.enrichLead triggers property lookup even when email + phone already exist
    let patched = null;
    const fakeRepo = {
      verifyCallerLeadAccess: async () => {},
      isOperatorEmail: () => false,
      getMasterLead: async () => ({
        id: 'lead-1',
        firstName: 'Stephen',
        lastName: 'Olmsted',
        email: 'stephen@olmsted.org',
        phone: '9528883000',
        propertyAddress: '20700 Linwood Rd',
        city: 'Excelsior',
        state: 'MN',
        zip: '55331',
        homeValue: 6720000,
        vertical: 'real_estate',
      }),
      patchMasterLead: async (_id, patch) => { patched = patch; },
      logAudit: async () => {},
    };
    global.fetch = async (url) => {
      if (String(url).includes('rentcast.io')) {
        return {
          ok: true,
          status: 200,
          json: async () => ([{ squareFootage: 5600, bedrooms: 5, bathrooms: 5, lotSize: 78408, yearBuilt: 2005 }]),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const svcRes = await enrichLead({
      repo: fakeRepo,
      env: { RENTCAST_API_KEY: 'rc-live-key' },
      caller: { uid: 'u1', email: 'agent@clickcontacts.com' },
      data: { masterLeadId: 'lead-1' },
    });
    assert.strictEqual(svcRes.ok, true);
    assert.strictEqual(svcRes.updated, true);
    assert.strictEqual(patched.sqft, 5600);
    assert.strictEqual(patched.beds, 5);
    assert.strictEqual(patched.lotAcres, 1.8);

    // 2. CRM payload carries property specs
    const crmPayload = normalizeLeadPayload({
      firstName: 'Stephen',
      lastName: 'Olmsted',
      propertyAddress: '20700 Linwood Rd',
      city: 'Excelsior',
      state: 'MN',
      homeValue: 6720000,
      sqft: 5600,
      beds: 5,
      baths: 5,
      buildYear: 2005,
      lotAcres: 1.8,
      estimatedEquity: 4900000,
      annualTax: 68500,
    });
    assert.strictEqual(crmPayload.property.sqft, 5600);
    assert.strictEqual(crmPayload.property.beds, 5);
    assert.strictEqual(crmPayload.property.baths, 5);
    assert.strictEqual(crmPayload.property.lotAcres, 1.8);
    assert.strictEqual(crmPayload.property.estimatedEquity, 4900000);
    assert.strictEqual(crmPayload.property.annualTax, 68500);

    // 3. Gemini deal extractor embeds sqft, beds/baths, lotAcres, equity in prompt
    let capturedPrompt = '';
    global.fetch = async (_url, opts) => {
      const body = JSON.parse(opts.body);
      capturedPrompt = body.contents[0].parts[0].text;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{
            content: {
              parts: [{ text: JSON.stringify({ dealSide: 'Listing', estValueUsd: 6720000, clickContractsSummary: 'Luxury Excelsior listing.' }) }],
            },
          }],
        }),
      };
    };
    await extractDealFromNotesWithGemini({
      notes: 'Owner plans to list in spring.',
      prospect: {
        name: 'Stephen Olmsted',
        propertyAddress: '20700 Linwood Rd',
        homeValue: 6720000,
        sqft: 5600,
        beds: 5,
        baths: 5,
        buildYear: 2005,
        lotAcres: 1.8,
        estimatedEquity: 4900000,
      },
      apiKey: 'gem-key',
    });
    assert.ok(capturedPrompt.includes('5,600 sq ft'));
    assert.ok(capturedPrompt.includes('5 bd / 5 ba'));
    assert.ok(capturedPrompt.includes('1.8 acres'));
    assert.ok(capturedPrompt.includes('$4,900,000'));

    // 4. Firestore searchMasterLeads projects PROPERTY_SPEC_FIELDS and signals
    let selectedFields = [];
    const fakeDb = {
      collection: () => ({
        where() { return this; },
        select(...fields) { selectedFields = fields; return this; },
        limit() { return this; },
        get: async () => ({ docs: [] }),
      }),
    };
    const fsRepo = createFirestoreRepository(fakeDb);
    await fsRepo.searchMasterLeads({
      callerUid: 'op',
      callerEmail: 'kosal@fin-tegration.com',
      query: 'Linwood',
      vertical: 'real_estate',
    });
    assert.ok(selectedFields.includes('signals'));
    for (const f of ['sqft', 'beds', 'baths', 'lotAcres', 'buildYear', 'salePrice', 'saleDate', 'estimatedEquity', 'annualTax']) {
      assert.ok(PROPERTY_SPEC_FIELDS.includes(f));
      assert.ok(selectedFields.includes(f), `searchMasterLeads projection missing ${f}`);
    }

    // 5. Readiness report surfaces propertyDetails capability
    const readiness = getIntegrationReadinessReport({ RENTCAST_API_KEY: 'rc-live' });
    assert.strictEqual(readiness.capabilities.enrichmentWaterfall.propertyDetails, true);
    assert.strictEqual(readiness.capabilities.enrichmentWaterfall.propertyDetailsProvider, 'rentcast');
    const gisOnlyReadiness = getIntegrationReadinessReport({});
    assert.strictEqual(gisOnlyReadiness.capabilities.enrichmentWaterfall.propertyDetails, false);
    assert.strictEqual(gisOnlyReadiness.capabilities.enrichmentWaterfall.propertyDetailsProvider, 'gis_only');

    console.log('PASS: service handler, CRM payload, Gemini context, search projection & readiness checks');
  } finally {
    global.fetch = origFetch;
  }
}

async function main() {
  await testPropertySpecsNormalizationAndGis();
  await testPropertyDetailsWaterfall();
  await testServiceHandlerCrmGeminiAndSearchProjection();
  console.log('\nALL PROPERTY SPECS & ENRICHMENT VERIFICATION TESTS PASSED.');
}

main().catch(err => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
