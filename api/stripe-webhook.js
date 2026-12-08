import { getSupabaseConfiguration } from "./_manager-auth.js";
import { db, isUuid, saveBilling, stripe, subscriptionFields, verifyStripeSignature } from "./_billing.js";
import { sendEmail, REPLY_TO } from "./_email.js";

// Yearly plans include assisted setup. If a company asked for setup earlier (and got the $99
// invoice) and then subscribes yearly, cancel that invoice if it's unpaid; if it was already
// paid, tell TYMRAK so the $99 can be refunded.
export async function includeSetupWithYearly(configuration, org, fields, { stripeApi = stripe, send = sendEmail } = {}) {
  if (fields.billing_interval !== "year" || fields.cancel_at_period_end || !["trialing", "active", "past_due"].includes(fields.status)) return null;
  const [row] = await db(configuration, `company_billing?organization_id=eq.${org}&select=setup_status,setup_invoice_id`);
  if (!["invoiced", "paid"].includes(row?.setup_status) || !row.setup_invoice_id) return null;
  const invoice = await stripeApi(`invoices/${row.setup_invoice_id}`);
  if (invoice.status === "open" || invoice.status === "draft") {
    if (invoice.status === "draft") await stripeApi(`invoices/${row.setup_invoice_id}`, { method: "DELETE" });
    else await stripeApi(`invoices/${row.setup_invoice_id}/void`, { method: "POST" });
    await saveBilling(configuration, org, { setup_status: "included", setup_invoice_url: null });
    return "setup_invoice_cancelled";
  }
  if (invoice.status === "paid") {
    await saveBilling(configuration, org, { setup_status: "included" });
    try { await send({ to: REPLY_TO, subject: "Refund the assisted setup: company moved to yearly",
      text: `A company paid the $99 assisted setup invoice (${row.setup_invoice_id}) and then subscribed yearly, which includes setup.\nRefund it in Stripe: open the invoice, then Refund.\nCompany ID: ${org}\n`,
      html: `<p>A company paid the $99 assisted setup invoice (<strong>${row.setup_invoice_id}</strong>) and then subscribed yearly, which includes setup.</p><p>Refund it in Stripe: open the invoice, then <strong>Refund</strong>.</p><p style="color:#716254">Company ID: ${org}</p>` }); }
    catch (error) { console.error("Setup refund email failed", { message: error?.message }); }
    return "setup_refund_needed";
  }
  return null;
}

// Stripe tells TYMRAK when a subscription starts, changes, fails to pay or ends. Every
// request must carry Stripe's signature (STRIPE_WEBHOOK_SECRET); each event is handled once.
export async function readRawBody(req) {
  if (typeof req.rawBody === "string") return req.rawBody;
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

export async function handleStripeEvent(configuration, event, { stripeApi = stripe } = {}) {
  const object = event.data?.object || {};
  const subscriptionEvent = ["customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"].includes(event.type);
  if (event.type === "checkout.session.completed" && object.mode === "subscription") {
    const org = object.client_reference_id || object.metadata?.organization_id;
    if (!isUuid(org) || !object.subscription) return "ignored";
    const subscription = await stripeApi(`subscriptions/${object.subscription}`);
    const fields = subscriptionFields(subscription);
    await saveBilling(configuration, org, fields);
    await includeSetupWithYearly(configuration, org, fields, { stripeApi });
    return "subscribed";
  }
  // A payment succeeded or failed: refresh the subscription from Stripe so the status
  // (active / payment failed) is current right away. Stripe's own emails tell the customer.
  // The assisted-setup invoice was paid.
  if (event.type === "invoice.paid" && object.metadata?.tymrak === "assisted_setup") {
    const org = object.metadata.organization_id;
    if (!isUuid(org)) return "ignored";
    await saveBilling(configuration, org, { setup_status: "paid", setup_invoice_url: null });
    return "setup_paid";
  }
  if (["invoice.paid", "invoice.payment_failed"].includes(event.type)) {
    const subscriptionId = object.parent?.subscription_details?.subscription || object.subscription;
    const id = typeof subscriptionId === "string" ? subscriptionId : subscriptionId?.id;
    if (!id) return "ignored";
    const subscription = await stripeApi(`subscriptions/${id}`);
    const org = subscription.metadata?.organization_id;
    if (!isUuid(org)) return "ignored";
    const [row] = await db(configuration, `company_billing?organization_id=eq.${org}&select=status,stripe_subscription_id`);
    if (row?.status === "complimentary" || (row?.stripe_subscription_id && row.stripe_subscription_id !== subscription.id)) return "ignored";
    await saveBilling(configuration, org, subscriptionFields(subscription));
    return event.type === "invoice.paid" ? "paid" : "payment_failed";
  }
  if (subscriptionEvent) {
    const org = object.metadata?.organization_id;
    if (!isUuid(org)) return "ignored";
    const [row] = await db(configuration, `company_billing?organization_id=eq.${org}&select=status,stripe_subscription_id`);
    if (row?.status === "complimentary") return "ignored";
    // A newer subscription for the company wins; events about an older one don't overwrite it.
    if (row?.stripe_subscription_id && row.stripe_subscription_id !== object.id && event.type !== "customer.subscription.created") return "ignored";
    const fields = subscriptionFields(event.type === "customer.subscription.deleted" ? { ...object, status: "canceled" } : object);
    await saveBilling(configuration, org, fields);
    await includeSetupWithYearly(configuration, org, fields, { stripeApi });
    return "updated";
  }
  return "ignored";
}

export default async function handler(req, res) {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return res.status(405).json({ error: "Method not allowed" }); }
  const raw = await readRawBody(req);
  if (!verifyStripeSignature(raw, req.headers?.["stripe-signature"], process.env.STRIPE_WEBHOOK_SECRET)) return res.status(400).json({ error: "Invalid signature" });
  const configuration = getSupabaseConfiguration();
  if (!configuration) return res.status(503).json({ error: "Unavailable" });
  let event;
  try { event = JSON.parse(raw); } catch { return res.status(400).json({ error: "Invalid event" }); }
  try {
    const seen = await db(configuration, `stripe_events?id=eq.${encodeURIComponent(event.id)}&select=id`);
    if (seen.length) return res.status(200).json({ received: true, duplicate: true });
    const outcome = await handleStripeEvent(configuration, event);
    await db(configuration, "stripe_events", { method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" }, body: JSON.stringify({ id: event.id, type: event.type }) });
    return res.status(200).json({ received: true, outcome });
  } catch (error) {
    console.error("Stripe webhook failed", { type: event?.type, message: error?.message });
    return res.status(500).json({ error: "Webhook handling failed" }); // Stripe retries
  }
}
