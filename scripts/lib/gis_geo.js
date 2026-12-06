'use strict';

/**
 * Shared ArcGIS geometry centroid & geodesic helpers for Click Contacts / AUM Engine miners.
 */

function _round6(n) {
  return Math.round(n * 1e6) / 1e6;
}

function _isValidLatLng(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 && (lat !== 0 || lng !== 0);
}

/**
 * Extract `{ lat, lng }` in WGS84 from an ArcGIS geometry (`{ x, y }` or `{ rings }`).
 * Uses shoelace area-weighted centroid for closed rings with vertex-average fallback.
 */
function extractArcgisLatLng(geometry) {
  if (!geometry || typeof geometry !== 'object') return null;

  if (geometry.x != null && geometry.y != null) {
    const lat = Number(geometry.y);
    const lng = Number(geometry.x);
    return _isValidLatLng(lat, lng) ? { lat: _round6(lat), lng: _round6(lng) } : null;
  }

  const ring = Array.isArray(geometry.rings) && Array.isArray(geometry.rings[0]) ? geometry.rings[0] : null;
  if (!ring || ring.length === 0) return null;

  const pts = ring.filter(pt => Array.isArray(pt) && pt.length >= 2 && Number.isFinite(Number(pt[0])) && Number.isFinite(Number(pt[1])));
  if (!pts.length) return null;

  // Compute shoelace polygon centroid when ring has >= 3 distinct vertices
  if (pts.length >= 3) {
    let areaSum = 0;
    let cx = 0;
    let cy = 0;
    for (let i = 0; i < pts.length; i++) {
      const [x0, y0] = [Number(pts[i][0]), Number(pts[i][1])];
      const [x1, y1] = [Number(pts[(i + 1) % pts.length][0]), Number(pts[(i + 1) % pts.length][1])];
      const cross = x0 * y1 - x1 * y0;
      areaSum += cross;
      cx += (x0 + x1) * cross;
      cy += (y0 + y1) * cross;
    }
    if (Math.abs(areaSum) > 1e-12) {
      const lng = cx / (3 * areaSum);
      const lat = cy / (3 * areaSum);
      if (_isValidLatLng(lat, lng)) return { lat: _round6(lat), lng: _round6(lng) };
    }
  }

  // Fallback: simple vertex average (ignoring duplicate closing vertex)
  const first = pts[0];
  const last = pts[pts.length - 1];
  const uniqueCount = (pts.length > 1 && Number(first[0]) === Number(last[0]) && Number(first[1]) === Number(last[1]))
    ? pts.length - 1
    : pts.length;

  let sumLng = 0;
  let sumLat = 0;
  for (let i = 0; i < uniqueCount; i++) {
    sumLng += Number(pts[i][0]);
    sumLat += Number(pts[i][1]);
  }
  const lat = sumLat / uniqueCount;
  const lng = sumLng / uniqueCount;
  return _isValidLatLng(lat, lng) ? { lat: _round6(lat), lng: _round6(lng) } : null;
}

function haversineMiles(lat1, lng1, lat2, lng2) {
  const toRad = d => (d * Math.PI) / 180;
  const R = 3958.8;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

module.exports = { extractArcgisLatLng, haversineMiles };
