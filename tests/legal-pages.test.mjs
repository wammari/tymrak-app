import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { blanks, publicPart, render } from "../scripts/build-legal-pages.mjs";

const read = path => fs.readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the published privacy policy is final: no reviewer notes, blanks or draft banner", () => {
  const part = publicPart(read("docs/legal-drafts/privacy-policy-draft.md"), "# Privacy Policy");
  assert.ok(part.startsWith("# Privacy Policy"));
  assert.deepEqual(blanks(part), []);
  const html = read("privacy.html");
  assert.doesNotMatch(html, /Notes for the reviewer|not yet publishable|\[REVIEWER|Draft for review|noindex|class="blank"/);
  assert.match(html, /Effective date:<\/strong> December 19, 2026/);
  assert.doesNotMatch(html, /href="\/terms"/, "no link to the terms until they're published");
  assert.deepEqual(blanks("Effective [DATE], within [30] days. [REVIEWER: check] [link](/x)"), ["[DATE]", "[30]", "[REVIEWER: check]"]);
  assert.doesNotMatch(render({ title: "T", body: "<p>x</p>", isDraft: false }), /noindex|Draft for review/);
});

test("the privacy policy has a short address and is linked from every page's footer", () => {
  const vercel = JSON.parse(read("vercel.json"));
  assert.deepEqual(vercel.rewrites, [{ source: "/privacy", destination: "/privacy.html" }]);
  assert.match(read("support.js"), /privacy\.href = "\/privacy"/);
  assert.match(read("cloudflare/public-assets.mjs"), /'privacy\.html'/);
  assert.match(read("docs/quickbooks-go-live.md"), /https:\/\/app\.tymrak\.com\/privacy/);
});
