# Clock security: photos and approved phones (added 21 December 2026)

Two company settings, both **off by default** (Manager portal → Clock security, admins only):

1. **Photo at clock-in and clock-out.** A live photo, reviewed by a person. No face recognition. Never on breaks.
2. **One approved phone per employee.** The first phone they clock with; any other needs a manager's approval.

They help prevent buddy punching; they don't make it impossible. A photo doesn't block a punch by itself: someone has to look.

## How it works
- `punch-camera.js` takes the photo and shrinks it. `api/employee-punch.js` saves it in the private `punch-photos` bucket, then
  records the punch; a refused punch's photo is deleted. Rules are enforced in the database (`202612210001_...sql`).
- Managers open one photo at a time through `api/punch-photo.js`, only for people they manage. There are no public links.
- `api/punch-photo-cleanup.js` runs daily and deletes photos after 90 days (and see `punch_photos_due`).
- `phone-id.js` makes a random ID per phone or browser; only its hash is stored. Reinstalling the app or clearing the
  browser makes a new ID, so a manager has to approve that phone again.

## Try it on an iPhone (needs a Mac; no paid Apple account)
The test version talks to the **test site** (staging), never to the live app.
1. Staging: in the Supabase project TYMRAK-STAGING, run any migrations it's missing, ending with `202612210001_...sql`.
2. On the Mac, with this branch checked out: `cd mobile`, `npm install`, `npm run ios:test`. Xcode opens.
3. App target → Signing & Capabilities → choose your Apple ID as the team. Plug in the iPhone, pick it, press Run.
4. Sign in with a **staging** test login. In the staging manager portal, turn on both Clock security settings.
5. Check each of these:
   - Clock in: the agreement appears once, iPhone asks for the camera, the photo is live and upright, the punch is recorded.
   - Tap Don't Allow for the camera: a clear message says how to turn it on in Settings, and nothing is recorded.
   - Lock the phone, or switch apps, while the camera is open: the camera closes and nothing is recorded.
   - Turn the phone sideways: the photo button is still reachable.
   - Clock out, and check that a break doesn't ask for a photo.
   - Sign in on a second phone: it's refused, and the manager can approve it.
   - The manager sees the photo on the timecard.
6. When finished, run `npm run ios` to go back to a build that uses the live app.

Known limit: deleting the app clears its random ID, so a reinstalled app needs approval again.

## Try it on an Android phone
Every pull request builds **TYMRAK Test** (GitHub → Actions → TYMRAK Android test app → Artifacts → `tymrak-test-site-app`). It
uses the test site, and installs beside the real app. The test site's Vercel Authentication must be off for the app to reach it.
Then follow the same checks as for the iPhone, and also: clock in with the phone's Back button pressed while the camera is open.

## Notes for Apple's reviewers (camera)
"The camera is used only if the employer turns on clock photos. It takes one photo when the employee taps Clock In or Clock Out,
after they agree. No face recognition or face data is used. Photos are visible to the employee's managers and deleted after 90 days."
App Privacy form: Photos or Videos → App Functionality, linked to the user, not used for tracking.

## One person per photo, and Photo review (added 29 December 2026)
- `face-counter.js` counts faces **on the phone** before a photo is sent. Two or more people: refused. No clear face: refused
  twice, then accepted and flagged. If the check can't run, the photo is accepted and marked "unchecked".
- It finds faces; it doesn't recognise anyone, and no recognition model is included. It is a phone-side check, so it can't be
  relied on as proof: a manager's look is what counts. Tested on 149 generated pictures (dark and blurry ones are often refused).
- `photo-review.html`: a manager marks each photo "Looks right" or "Not them". "Not them" doesn't change the punch.
- Migration: `202612290001_photo_review.sql`, after `202612210001_...sql`.

## Release order
1. A privacy lawyer reviews the photo wording (agreement in `punch-camera.js`, section 3 and 8 of the privacy policy), then set
   the policy's new effective date and tell account holders.
2. Back up, then run the migration on a test project, then production. Check the `punch-photos` bucket exists and is **private**.
3. Check `CRON_SECRET` is set in Vercel (the daily clean-up needs it).
4. Deploy the web app. Nothing changes for any company yet.
5. Test on a real iPhone and a real Android phone with a test company: allow the camera, refuse it, clock in and out, second phone.
6. Update the store forms: Google Play Data safety and Apple App Privacy (photos, for app functionality, linked to the user, not
   for tracking). Submit the new app version. Don't change a version that is already under review.
7. Turn the settings on for a company only when its employees have the new app version. Older versions can't send a photo or phone ID.
