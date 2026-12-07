'use strict';

const {
  resolveClickContactsAppUrl,
  resolveClickContactsFromEmail,
} = require('./lib/env_config');

function resolveDigestBrand(events = [], poolData = {}, env = process.env) {
  const isClickContacts =
    poolData?.app === 'click_contacts' ||
    String(poolData?.vertical || '').toLowerCase() === 'real_estate' ||
    events.some(e => e?.app === 'click-contacts');

  if (isClickContacts) {
    return {
      isClickContacts: true,
      brandName: 'Click Contacts',
      badgeText: 'CLICK CONTACTS · CLICK SUITE',
      appUrl: resolveClickContactsAppUrl(env),
      fromName: env.CLICK_CONTACTS_FROM_NAME || 'Click Contacts',
      fromEmail: resolveClickContactsFromEmail(env),
      audienceNote: "You're receiving this because you're an active Click Contacts workspace member.",
      pageBg: '#F1F2F2',
      cardBg: '#FFFFFF',
      cardBorder: '#D8E0E4',
      textPrimary: '#0D1717',
      textMuted: '#63676A',
      headerBg: '#003A48',
      accentColor: '#E55424',
      linkColor: '#003A48',
    };
  }

  return {
    isClickContacts: false,
    brandName: 'The AUM Engine',
    badgeText: 'THE AUM ENGINE',
    appUrl: 'https://theaumengine.web.app',
    fromName: env.DIGEST_FROM_NAME || 'The AUM Engine',
    fromEmail: 'hello@theaumengine.com',
    audienceNote: "You're receiving this because you're an active AUM Engine pilot advisor.",
    pageBg: '#0f172a',
    cardBg: '#1e293b',
    cardBorder: '#334155',
    textPrimary: '#f1f5f9',
    textMuted: '#94a3b8',
    headerBg: 'linear-gradient(135deg,#6366f1,#8b5cf6)',
    accentColor: 'linear-gradient(135deg,#6366f1,#8b5cf6)',
    linkColor: '#6366f1',
  };
}

function buildDigestContent(name, dateStr, events = [], poolData = {}) {
  const brand          = resolveDigestBrand(events, poolData);
  const outreachSent   = events.filter(e => e.event === 'outreach_sent').length;
  const repliesLogged  = events.filter(e => e.event === 'reply_logged').length;
  const meetingsBooked = events.filter(e => e.event === 'meeting_booked').length;
  const contractsSent  = events.filter(e => e.event === 'sent_to_click_contracts').length;
  const statusChanges  = events.filter(e => e.event === 'lead_status_changed');

  const statusLines = statusChanges.slice(0, 10)
    .map(e => `  • Lead ${e.leadId || '?'} → ${e.toStatus || 'updated'}`)
    .join('\n') || '  (none)';

  const text = [
    `${brand.brandName} Daily Report — ${dateStr}`,
    '',
    `Hi ${name},`,
    '',
    `Here's your activity summary for the past 24 hours:`,
    '',
    `📤 Outreach Sent:    ${outreachSent}`,
    `💬 Replies Logged:   ${repliesLogged}`,
    `📅 Meetings Booked:  ${meetingsBooked}`,
    ...(brand.isClickContacts ? [`📋 Click Contracts:  ${contractsSent}`] : []),
    `🔄 Status Updates:   ${statusChanges.length}`,
    '',
    '── Pipeline Moves ──────────────────────',
    statusLines,
    '',
    'View your full pipeline:',
    brand.appUrl,
    '',
    `— ${brand.brandName}`,
  ].join('\n');

  const statusRows = statusChanges.slice(0, 10).map(e => `
    <tr>
      <td style="padding:6px 12px;border-bottom:1px solid ${brand.cardBorder};color:${brand.textPrimary};font-size:13px;">
        Lead ${e.leadId ? e.leadId.slice(0, 8) + '…' : '—'}
      </td>
      <td style="padding:6px 12px;border-bottom:1px solid ${brand.cardBorder};color:${brand.textMuted};font-size:13px;">
        ${e.fromStatus || '—'}
      </td>
      <td style="padding:6px 12px;border-bottom:1px solid ${brand.cardBorder};color:${brand.textMuted};font-size:13px;">→</td>
      <td style="padding:6px 12px;border-bottom:1px solid ${brand.cardBorder};color:${brand.isClickContacts ? '#0F766E' : '#4ade80'};font-weight:600;font-size:13px;">
        ${e.toStatus || '—'}
      </td>
    </tr>`).join('');

  const pipelineSection = statusChanges.length > 0 ? `
    <div style="background:${brand.cardBg};border-radius:${brand.isClickContacts ? '0px' : '12px'};padding:20px;margin-bottom:24px;border:1px solid ${brand.cardBorder};">
      <div style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:${brand.linkColor};margin-bottom:12px;font-weight:600;">
        ── Pipeline Moves
      </div>
      <table style="width:100%;border-collapse:collapse;">
        ${statusRows}
      </table>
    </div>` : `
    <div style="background:${brand.cardBg};border-radius:${brand.isClickContacts ? '0px' : '12px'};padding:16px 20px;margin-bottom:24px;border:1px solid ${brand.cardBorder};color:${brand.textMuted};font-size:13px;text-align:center;">
      No pipeline moves in the last 24 hours.
    </div>`;

  const fourthCard = brand.isClickContacts
    ? `<div style="background:${brand.cardBg};border-radius:0px;padding:24px 20px;text-align:center;border:1px solid ${brand.cardBorder};">
         <div style="font-size:36px;font-weight:800;color:#E55424;line-height:1;">${contractsSent}</div>
         <div style="font-size:11px;color:${brand.textMuted};margin-top:8px;text-transform:uppercase;letter-spacing:1.5px;">📋 Click Contracts</div>
       </div>`
    : `<div style="background:${brand.cardBg};border-radius:12px;padding:24px 20px;text-align:center;border:1px solid ${brand.cardBorder};">
         <div style="font-size:36px;font-weight:800;color:#f59e0b;line-height:1;">${statusChanges.length}</div>
         <div style="font-size:11px;color:${brand.textMuted};margin-top:8px;text-transform:uppercase;letter-spacing:1.5px;">🔄 Status Updates</div>
       </div>`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1.0">
  <title>${brand.brandName} Daily Report</title>
</head>
<body style="margin:0;padding:0;background:${brand.pageBg};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:${brand.textPrimary};">
  <div style="max-width:600px;margin:0 auto;padding:40px 20px;">
    <div style="text-align:center;margin-bottom:36px;">
      <div style="display:inline-block;background:${brand.headerBg};border-radius:${brand.isClickContacts ? '0px' : '8px'};padding:6px 16px;font-size:11px;letter-spacing:3px;text-transform:uppercase;font-weight:700;color:#fff;margin-bottom:16px;">
        ${brand.badgeText}
      </div>
      <h1 style="margin:0;font-size:26px;font-weight:700;color:${brand.textPrimary};letter-spacing:-0.5px;">
        Daily Report
      </h1>
      <p style="margin:8px 0 0;color:${brand.textMuted};font-size:14px;">${dateStr}</p>
    </div>

    <p style="color:${brand.textMuted};margin:0 0 28px;font-size:15px;line-height:1.6;">
      Hi <strong style="color:${brand.textPrimary};">${name}</strong>, here's your activity summary for the past 24 hours.
    </p>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:28px;">
      <div style="background:${brand.cardBg};border-radius:${brand.isClickContacts ? '0px' : '12px'};padding:24px 20px;text-align:center;border:1px solid ${brand.cardBorder};">
        <div style="font-size:36px;font-weight:800;color:${brand.linkColor};line-height:1;">${outreachSent}</div>
        <div style="font-size:11px;color:${brand.textMuted};margin-top:8px;text-transform:uppercase;letter-spacing:1.5px;">📤 Outreach Sent</div>
      </div>
      <div style="background:${brand.cardBg};border-radius:${brand.isClickContacts ? '0px' : '12px'};padding:24px 20px;text-align:center;border:1px solid ${brand.cardBorder};">
        <div style="font-size:36px;font-weight:800;color:${brand.isClickContacts ? '#008080' : '#06b6d4'};line-height:1;">${repliesLogged}</div>
        <div style="font-size:11px;color:${brand.textMuted};margin-top:8px;text-transform:uppercase;letter-spacing:1.5px;">💬 Replies Logged</div>
      </div>
      <div style="background:${brand.cardBg};border-radius:${brand.isClickContacts ? '0px' : '12px'};padding:24px 20px;text-align:center;border:1px solid ${brand.cardBorder};">
        <div style="font-size:36px;font-weight:800;color:${brand.isClickContacts ? '#0F766E' : '#4ade80'};line-height:1;">${meetingsBooked}</div>
        <div style="font-size:11px;color:${brand.textMuted};margin-top:8px;text-transform:uppercase;letter-spacing:1.5px;">📅 Meetings Booked</div>
      </div>
      ${fourthCard}
    </div>

    ${pipelineSection}

    <div style="text-align:center;margin-bottom:32px;">
      <a href="${brand.appUrl}"
         style="display:inline-block;background:${brand.accentColor};color:#fff;text-decoration:none;padding:14px 40px;border-radius:${brand.isClickContacts ? '0px' : '8px'};font-weight:600;font-size:15px;letter-spacing:0.3px;">
        View Full Pipeline →
      </a>
    </div>

    <div style="text-align:center;color:${brand.textMuted};font-size:12px;border-top:1px solid ${brand.cardBorder};padding-top:24px;line-height:1.8;">
      <p style="margin:0;">
        Sent by <a href="${brand.appUrl}" style="color:${brand.linkColor};text-decoration:none;font-weight:600;">${brand.brandName}</a>
      </p>
      <p style="margin:4px 0 0;">kosal@fin-tegration.com</p>
      <p style="margin:8px 0 0;opacity:0.75;">${brand.audienceNote}</p>
    </div>
  </div>
</body>
</html>`;

  return {
    brand,
    subject: `📊 Your ${brand.brandName} Daily Report — ${dateStr}`,
    text,
    html,
    stats: { outreachSent, repliesLogged, meetingsBooked, contractsSent, statusChanges },
  };
}

module.exports = {
  resolveDigestBrand,
  buildDigestContent,
};
