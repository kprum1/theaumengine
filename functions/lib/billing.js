'use strict';

const {
  isConfiguredSecret,
  resolveClickContactsAppUrl,
  resolveAumEngineAppUrl,
} = require('./env_config');
const { computeServiceStates } = require('./routing_sharding');

const PLAN_LEAD_CAPS = {
  solo: 25,
  team: 75,
  founding_cohort: 25,
};

function _resolveCheckoutBaseUrl({ isClickContacts, requestedOrigin, env }) {
  return isClickContacts
    ? resolveClickContactsAppUrl(env, requestedOrigin)
    : resolveAumEngineAppUrl(env, requestedOrigin);
}

async function resolveCheckoutMode({ stripeClient, configuredPriceId, env = process.env }) {
  const override = String(env.STRIPE_CHECKOUT_MODE || 'auto').trim().toLowerCase();
  if (override === 'subscription' || override === 'payment') {
    return override;
  }
  if (configuredPriceId && stripeClient?.prices?.retrieve) {
    try {
      const priceObj = await stripeClient.prices.retrieve(configuredPriceId);
      if (priceObj?.type === 'recurring' || Boolean(priceObj?.recurring)) {
        return 'subscription';
      }
      return 'payment';
    } catch (_) {
      return 'payment';
    }
  }
  return 'payment';
}

async function buildCheckoutSessionParams({ stripeClient, body = {}, originHeader = '', env = process.env }) {
  const { email, app, vertical, firmName, geography, nicheIds, plan, returnOrigin } = body || {};
  const isClickContacts = app === 'click_contacts' || vertical === 'real_estate';
  const baseUrl = _resolveCheckoutBaseUrl({
    isClickContacts,
    requestedOrigin: returnOrigin || originHeader,
    env,
  });
  const resolvedVert = vertical || (isClickContacts ? 'real_estate' : 'financial_advisor');
  const resolvedPlan = String(plan || '').trim().toLowerCase() === 'team' ? 'team' : 'solo';

  const rawPriceId = isClickContacts
    ? (resolvedPlan === 'team' ? env.STRIPE_PRICE_ID_CC_TEAM : env.STRIPE_PRICE_ID_CC_SOLO)
    : '';
  const configuredPriceId = isConfiguredSecret(rawPriceId) ? rawPriceId.trim() : '';

  const mode = await resolveCheckoutMode({ stripeClient, configuredPriceId, env });
  const unitAmountCents = (isClickContacts && resolvedPlan === 'team') ? 125000 : 50000;

  const lineItem = configuredPriceId
    ? { price: configuredPriceId, quantity: 1 }
    : {
        price_data: {
          currency: 'usd',
          unit_amount: unitAmountCents,
          ...(mode === 'subscription' ? { recurring: { interval: 'month' } } : {}),
          product_data: {
            name: isClickContacts
              ? (resolvedPlan === 'team' ? 'Click Contacts — Team Seat' : 'Click Contacts — Solo Seat')
              : 'The AUM Engine — Founding Cohort Access',
            description: isClickContacts
              ? 'Territory provisioning, Real Estate & Advisor niche targeting, outreach studio, and Click Contracts handoff.'
              : 'One-time setup fee. Includes onboarding, niche configuration, and your first batch of exclusive niche-qualified prospects.',
            ...(!isClickContacts ? { images: ['https://theaumengine.web.app/assets/og-image.png'] } : {}),
          },
        },
        quantity: 1,
      };

  const metadata = {
    source: isClickContacts ? 'click_contacts_checkout' : 'founding_cohort',
    app: isClickContacts ? 'click_contacts' : 'aum_engine',
    vertical: resolvedVert,
    plan: isClickContacts ? resolvedPlan : 'founding_cohort',
    requested_email: email || '',
    firmName: String(firmName || '').slice(0, 120),
    geography: String(geography || '').slice(0, 120),
    nicheIds: Array.isArray(nicheIds) ? nicheIds.join(',').slice(0, 200) : '',
  };

  return {
    payment_method_types: ['card'],
    mode,
    customer_email: email || undefined,
    allow_promotion_codes: true,
    line_items: [lineItem],
    success_url: `${baseUrl}/?payment=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${baseUrl}/?payment=cancelled`,
    metadata,
    ...(mode === 'subscription' ? { subscription_data: { metadata } } : {}),
  };
}

async function _updateMatchingBillingDocs(db, { customerId, subscriptionId }, patch) {
  let updated = 0;
  const targets = ['advisor_pool', 'advisor_pool_pending'];

  for (const col of targets) {
    const matchedRefs = new Map();
    if (customerId) {
      const snap = await db.collection(col).where('stripeCustomerId', '==', customerId).limit(5).get().catch(() => ({ docs: [] }));
      for (const d of (snap.docs || [])) matchedRefs.set(d.id, d.ref);
    }
    if (subscriptionId) {
      const snap = await db.collection(col).where('stripeSubscriptionId', '==', subscriptionId).limit(5).get().catch(() => ({ docs: [] }));
      for (const d of (snap.docs || [])) matchedRefs.set(d.id, d.ref);
    }
    for (const ref of matchedRefs.values()) {
      await ref.update(patch);
      updated++;
    }
  }
  return updated;
}

async function handleStripeWebhookEvent({ event, db, repo = null, logger = console }) {
  const now = new Date().toISOString();
  const useRepo = Boolean(repo && typeof repo.upsertAdvisorBilling === 'function' && typeof repo.updateBillingByStripeIds === 'function');
  const writeAudit = async (eventName, payload) => {
    if (useRepo && typeof repo.logAudit === 'function') {
      await repo.logAudit(eventName, payload);
    } else if (db) {
      await db.collection('routing_logs').add({ event: eventName, ...payload });
    }
  };

  if (event.type === 'checkout.session.completed') {
    const session = event.data?.object || {};
    const customerEmail = (session.customer_email || session.customer_details?.email || session.metadata?.requested_email || '').toLowerCase().trim();
    const sessionId = session.id || '';
    const amountPaid = session.amount_total || 0;
    const customerId = typeof session.customer === 'string' ? session.customer : (session.customer?.id || null);
    const subscriptionId = typeof session.subscription === 'string' ? session.subscription : (session.subscription?.id || null);
    const meta = session.metadata || {};
    const plan = String(meta.plan || 'solo').toLowerCase();
    const activeLeadCap = PLAN_LEAD_CAPS[plan] || 25;
    const subscriptionStatus = subscriptionId ? 'active' : 'paid';

    logger.info(`[StripeWebhook] Payment confirmed — ${customerEmail || 'no-email'} — $${(amountPaid / 100).toFixed(2)} — session:${sessionId}`);
    if (!customerEmail) {
      return { handled: true, action: 'skipped_no_email' };
    }

    const metaNicheIds = meta.nicheIds ? String(meta.nicheIds).split(',').map(s => s.trim()).filter(Boolean) : [];
    const metaState = meta.geography ? String(meta.geography).trim().toUpperCase().slice(0, 2) : '';
    const provisionalStates = /^[A-Z]{2}$/.test(metaState) ? [metaState] : [];
    const pendingRecord = {
      email: customerEmail,
      status: 'pending_gmail',
      stripeSessionId: sessionId,
      stripeCustomerId: customerId,
      stripeSubscriptionId: subscriptionId,
      subscriptionStatus,
      plan,
      amountPaidCents: amountPaid,
      source: meta.source || 'stripe_checkout',
      app: meta.app || 'aum_engine',
      vertical: meta.vertical || 'financial_advisor',
      cohort: 'Cohort-2-2026',
      nicheIds: metaNicheIds,
      licensedStates: provisionalStates,
      serviceStates: computeServiceStates(provisionalStates),
      activeLeadCap,
      calendarCapacity: plan === 'team' ? 20 : 8,
      eligibleForRouting: false,
      routingTier: plan === 'team' ? 'team' : 'standard',
      firmName: meta.firmName || '',
      geography: meta.geography || '',
      createdAt: now,
      updatedAt: now,
    };

    if (useRepo) {
      await repo.upsertAdvisorBilling({
        email: customerEmail,
        plan,
        activeLeadCap,
        stripeSessionId: sessionId,
        stripeCustomerId: customerId,
        stripeSubscriptionId: subscriptionId,
        subscriptionStatus,
        pendingRecord,
      });
    } else {
      // If user already exists in active advisor_pool by email, attach Stripe billing metadata directly
      const activeSnap = await db.collection('advisor_pool').where('email', '==', customerEmail).limit(1).get().catch(() => ({ empty: true, docs: [] }));
      if (!activeSnap.empty) {
        await activeSnap.docs[0].ref.update({
          plan,
          activeLeadCap,
          stripeSessionId: sessionId,
          ...(customerId ? { stripeCustomerId: customerId } : {}),
          ...(subscriptionId ? { stripeSubscriptionId: subscriptionId } : {}),
          subscriptionStatus,
          billingUpdatedAt: now,
          updatedAt: now,
        });
      }

      // Write provisional advisor_pool_pending if not already created (idempotent)
      const existing = await db.collection('advisor_pool_pending')
        .where('email', '==', customerEmail)
        .limit(1)
        .get();

      if (existing.empty) {
        await db.collection('advisor_pool_pending').doc(customerEmail.replace('@', '_at_')).set(pendingRecord);
      } else if (customerId || subscriptionId) {
        await existing.docs[0].ref.update({
          ...(customerId ? { stripeCustomerId: customerId } : {}),
          ...(subscriptionId ? { stripeSubscriptionId: subscriptionId } : {}),
          subscriptionStatus,
          plan,
          activeLeadCap,
          updatedAt: now,
        });
      }
    }

    await writeAudit('stripe_payment_received', {
      agentId: 'stripeWebhook_v2',
      email: customerEmail,
      plan,
      sessionId,
      customerId,
      subscriptionId,
      amountPaid,
      timestamp: now,
      detail: `Stripe checkout completed (${plan}) — provisional/active billing updated`,
    });

    return { handled: true, action: 'checkout_completed', email: customerEmail, plan };
  }

  if (event.type === 'customer.subscription.updated') {
    const sub = event.data?.object || {};
    const customerId = typeof sub.customer === 'string' ? sub.customer : (sub.customer?.id || null);
    const subscriptionId = sub.id || null;
    const status = String(sub.status || 'active');
    const patch = {
      subscriptionStatus: status,
      cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end),
      currentPeriodEnd: sub.current_period_end ? new Date(sub.current_period_end * 1000).toISOString() : null,
      billingUpdatedAt: now,
      updatedAt: now,
    };
    const updated = useRepo
      ? await repo.updateBillingByStripeIds({ customerId, subscriptionId }, patch)
      : await _updateMatchingBillingDocs(db, { customerId, subscriptionId }, patch);
    await writeAudit('stripe_subscription_updated', {
      agentId: 'stripeWebhook_v2',
      customerId,
      subscriptionId,
      status,
      updatedDocs: updated,
      timestamp: now,
      detail: `Subscription ${subscriptionId || ''} status -> ${status}`,
    });
    return { handled: true, action: 'subscription_updated', status, updatedDocs: updated };
  }

  if (event.type === 'customer.subscription.deleted') {
    const sub = event.data?.object || {};
    const customerId = typeof sub.customer === 'string' ? sub.customer : (sub.customer?.id || null);
    const subscriptionId = sub.id || null;
    const patch = {
      subscriptionStatus: 'canceled',
      eligibleForRouting: false,
      billingUpdatedAt: now,
      updatedAt: now,
    };
    const updated = useRepo
      ? await repo.updateBillingByStripeIds({ customerId, subscriptionId }, patch)
      : await _updateMatchingBillingDocs(db, { customerId, subscriptionId }, patch);
    await writeAudit('stripe_subscription_canceled', {
      agentId: 'stripeWebhook_v2',
      customerId,
      subscriptionId,
      updatedDocs: updated,
      timestamp: now,
      detail: `Subscription ${subscriptionId || ''} canceled — routing paused`,
    });
    return { handled: true, action: 'subscription_deleted', updatedDocs: updated };
  }

  if (event.type === 'invoice.payment_failed') {
    const inv = event.data?.object || {};
    const customerId = typeof inv.customer === 'string' ? inv.customer : (inv.customer?.id || null);
    const subscriptionId = typeof inv.subscription === 'string' ? inv.subscription : (inv.subscription?.id || null);
    const patch = {
      subscriptionStatus: 'past_due',
      billingUpdatedAt: now,
      updatedAt: now,
    };
    const updated = useRepo
      ? await repo.updateBillingByStripeIds({ customerId, subscriptionId }, patch)
      : await _updateMatchingBillingDocs(db, { customerId, subscriptionId }, patch);
    await writeAudit('stripe_payment_failed', {
      agentId: 'stripeWebhook_v2',
      customerId,
      subscriptionId,
      updatedDocs: updated,
      timestamp: now,
      detail: `Invoice payment failed for customer ${customerId || 'unknown'}`,
    });
    return { handled: true, action: 'invoice_payment_failed', updatedDocs: updated };
  }

  return { handled: false, action: 'ignored', type: event.type };
}

async function createCustomerPortalSession({ stripeClient, db, repo = null, caller, data = {}, env = process.env }) {
  let customerId = '';
  const useRepo = Boolean(repo && typeof repo.getAdvisorPoolDoc === 'function');

  let poolData = {};
  let poolExists = false;
  if (useRepo) {
    const doc = await repo.getAdvisorPoolDoc(caller.uid).catch(() => null);
    if (doc) {
      poolData = doc;
      poolExists = true;
    }
  } else if (db) {
    const poolSnap = await db.collection('advisor_pool').doc(caller.uid).get().catch(() => null);
    if (poolSnap?.exists) {
      poolData = poolSnap.data() || {};
      poolExists = true;
    }
  }

  if (typeof poolData.stripeCustomerId === 'string' && poolData.stripeCustomerId.trim()) {
    customerId = poolData.stripeCustomerId.trim();
  }

  if (!customerId && caller.email && stripeClient?.customers?.list) {
    const found = await stripeClient.customers.list({ email: caller.email.toLowerCase(), limit: 1 });
    const first = found?.data?.[0];
    if (first?.id) {
      customerId = first.id;
      if (poolExists) {
        if (useRepo && typeof repo.setAdvisorStripeCustomerId === 'function') {
          await repo.setAdvisorStripeCustomerId(caller.uid, customerId).catch(() => {});
        } else if (db) {
          await db.collection('advisor_pool').doc(caller.uid).update({
            stripeCustomerId: customerId,
            updatedAt: new Date().toISOString(),
          }).catch(() => {});
        }
      }
    }
  }

  if (!customerId) {
    const err = new Error('No active Stripe billing profile found for this account yet.');
    err.code = 'failed-precondition';
    throw err;
  }

  const isClickContacts = data.app === 'click_contacts' || poolData.app === 'click_contacts' || poolData.vertical === 'real_estate';
  const returnUrl = _resolveCheckoutBaseUrl({
    isClickContacts,
    requestedOrigin: data.returnOrigin || '',
    env,
  });

  const portal = await stripeClient.billingPortal.sessions.create({
    customer: customerId,
    return_url: `${returnUrl}/`,
  });

  return { ok: true, url: portal.url };
}

module.exports = {
  PLAN_LEAD_CAPS,
  resolveCheckoutMode,
  buildCheckoutSessionParams,
  handleStripeWebhookEvent,
  createCustomerPortalSession,
};
