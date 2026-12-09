import { requireManager } from "./_manager-auth.js";
import { getSiteUrl } from "./_deployment-config.js";
import { SETUP_CENTS, TRIAL_DAYS, activeEmployeeCount, billingSummary, db, isInterval, saveBilling, stripe, tymrakPortalConfiguration, tymrakPrice } from "./_billing.js";
import { assistedSetupEmail, sendEmail, REPLY_TO } from "./_email.js";

// Billing for the selected company. Company admins only (managers don't see or change billing).
//   GET                      plan, price, trial and subscription state
//   POST {action:"checkout", interval:"month"|"year"} a Stripe Checkout page to subscribe (card entered at Stripe, never here)
//   POST {action:"portal"}   the Stripe billing portal: change card, see invoices, cancel
//   POST {action:"setup"}    ask for assisted setup ($99 invoice, or included with a yearly plan)
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (!["GET", "POST"].includes(req.method)) { res.setHeader("Allow", "GET, POST"); return res.status(405).json({ error: "Method not allowed" }); }
  try {
    const auth = await requireManager(req, { allowWhenLocked: true });
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
    if (auth.role !== "admin") return res.status(403).json({ error: "Only a company admin can manage billing." });
    const configuration = auth.configuration, org = auth.organizationId;
    const [company] = await db(configuration, `organizations?id=eq.${org}&select=id,name,created_at`);
    const [row] = await db(configuration, `company_billing?organization_id=eq.${org}&select=*`);
    const employees = await activeEmployeeCount(configuration, org);
    const summary = billingSummary(row, company, employees);
    if (req.method === "GET") return res.status(200).json({ company: company.name, ...summary, stripeReady: Boolean(process.env.STRIPE_SECRET_KEY) });

    const action = req.body?.action;
    if (!process.env.STRIPE_SECRET_KEY) return res.status(503).json({ error: "Online payments aren't switched on yet. Please contact info@tymrak.com." });
    const site = getSiteUrl();
    if (action === "portal") {
      if (!row?.stripe_customer_id) return res.status(409).json({ error: "Subscribe first; then you can manage billing here." });
      const configuration_id = await tymrakPortalConfiguration(undefined, `${site}/billing.html`);
      const portal = await stripe("billing_portal/sessions", { method: "POST", body: { customer: row.stripe_customer_id, configuration: configuration_id, return_url: `${site}/billing.html` } });
      return res.status(200).json({ url: portal.url });
    }
    if (action === "setup") {
      if (summary.setupStatus) return res.status(409).json({ error: "Assisted setup is already requested for this business." });
      let invoiceUrl = null, invoiceId = null;
      if (!summary.setupIncluded) {
        let customer = row?.stripe_customer_id;
        if (!customer) {
          customer = (await stripe("customers", { method: "POST", idempotencyKey: `customer-${org}`, body: {
            name: company.name, email: auth.user.email || undefined, metadata: { organization_id: org } } })).id;
          await saveBilling(configuration, org, { stripe_customer_id: customer, ...(row ? {} : { status: "trialing", trial_ends_at: summary.trialEndsAt }) });
        }
        const meta = { tymrak: "assisted_setup", organization_id: org };
        const invoice = await stripe("invoices", { method: "POST", idempotencyKey: `setup-invoice-${org}`, body: {
          // A service: invoices aren't sold through Managed Payments (checkout only), so TYMRAK's
          // corporation is the seller of record for it.
          customer, collection_method: "send_invoice", days_until_due: 7, auto_advance: true, pending_invoice_items_behavior: "exclude",
          description: "TYMRAK assisted setup: we add your employees, set up your workplaces and geofences, connect QuickBooks and train your manager.",
          metadata: meta } });
        await stripe("invoiceitems", { method: "POST", idempotencyKey: `setup-item-${org}`, body: {
          customer, invoice: invoice.id, amount: SETUP_CENTS, currency: "cad", description: "TYMRAK assisted setup (one time)", metadata: meta } });
        await stripe(`invoices/${invoice.id}/finalize`, { method: "POST", idempotencyKey: `setup-finalize-${org}` });
        const sent = await stripe(`invoices/${invoice.id}/send`, { method: "POST", idempotencyKey: `setup-send-${org}` });
        invoiceId = invoice.id; invoiceUrl = sent.hosted_invoice_url || null;
      }
      await saveBilling(configuration, org, { setup_status: summary.setupIncluded ? "included" : "invoiced", setup_requested_at: new Date().toISOString(),
        setup_invoice_id: invoiceId, setup_invoice_url: invoiceUrl });
      try { await sendEmail({ to: REPLY_TO, replyTo: auth.user.email || undefined, ...assistedSetupEmail({ companyName: company.name, adminEmail: auth.user.email || "(unknown)", included: summary.setupIncluded, invoiceUrl, employees }) }); }
      catch (error) { console.error("Assisted setup email failed", { message: error?.message }); }
      return res.status(200).json({ setupStatus: summary.setupIncluded ? "included" : "invoiced", invoiceUrl });
    }
    if (summary.complimentary) return res.status(409).json({ error: "This company has complimentary access: there's nothing to pay." });
    if (action !== "checkout") return res.status(400).json({ error: "Unknown billing action" });
    if (summary.subscribed) return res.status(409).json({ error: "This company is already subscribed. Use Manage billing to make changes." });
    const interval = req.body?.interval ?? "month";
    if (!isInterval(interval)) return res.status(400).json({ error: "Choose monthly or yearly" });
    const price = await tymrakPrice(undefined, interval);
    let customer = row?.stripe_customer_id;
    if (!customer) {
      const created = await stripe("customers", { method: "POST", idempotencyKey: `customer-${org}`, body: {
        name: company.name, email: auth.user.email || undefined, metadata: { organization_id: org } } });
      customer = created.id;
      await saveBilling(configuration, org, { stripe_customer_id: customer, ...(row ? {} : { status: "trialing", trial_ends_at: summary.trialEndsAt }) });
    }
    // Subscribing during the trial keeps the remaining trial: the first charge is when it ends.
    const trialEnd = Math.floor(new Date(summary.trialEndsAt).getTime() / 1000);
    const keepTrial = trialEnd - Date.now() / 1000 > 2 * 86400;
    const session = await stripe("checkout/sessions", { method: "POST", body: {
      mode: "subscription", customer, client_reference_id: org,
      line_items: [{ price, quantity: Math.max(1, employees) }],
      subscription_data: { metadata: { organization_id: org, plan: interval }, billing_mode: { type: "flexible" }, ...(keepTrial ? { trial_end: trialEnd } : {}) },
      metadata: { organization_id: org },
      billing_address_collection: "required", customer_update: { address: "auto", name: "auto" },
      ...(process.env.STRIPE_AUTOMATIC_TAX === "true" ? { automatic_tax: { enabled: true } } : {}),
      allow_promotion_codes: true,
      success_url: `${site}/billing.html?subscribed=1`, cancel_url: `${site}/billing.html`
    } });
    return res.status(200).json({ url: session.url, trialDays: keepTrial ? Math.ceil((trialEnd - Date.now() / 1000) / 86400) : 0, freeTrialLength: TRIAL_DAYS });
  } catch (error) {
    console.error("Billing request failed", { message: error?.message, stripeCode: error?.stripeCode || null });
    return res.status(502).json({ error: "Billing is unavailable right now. Please try again." });
  }
}
