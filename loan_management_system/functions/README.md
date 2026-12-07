# USSD webhook

The `ussdWebhook` HTTP function accepts Africa's Talking-style `POST`
requests using either JSON or `application/x-www-form-urlencoded` fields:
`sessionId`, `serviceCode`, `phoneNumber`, and cumulative `text`. Responses
are plain text prefixed with `CON ` or `END `.

The webhook finds the member by phone number in `members` (the record the
SACCO admin keeps), so a member does not need a mobile-app account to use
USSD. It writes loan requests and deposit requests to the existing `loans` and
`deposits` collections, keyed by `memberId` (`userId` is set when the member
has an app account, otherwise `null`). Balances come from the member's deposit
and loan records. Mini statements read `transactions` when available and
otherwise combine deposits, loans and repayments.

Rules the webhook enforces:

- Every request must carry the webhook key (see below), or it gets `403`.
- USSD PINs are salted scrypt hashes in the `ussdPins` collection, which apps
  and browsers cannot read or write (see `firestore.rules`).
- Every step that changes something checks the PIN again in the same request,
  including the last step of "Change PIN".
- Five wrong PINs lock USSD for 15 minutes.
- A member can have only one loan request awaiting approval. The amount must
  fit within `members.loanLimit` minus outstanding active loans, and an
  overdue loan blocks new requests. This is checked inside the transaction
  that creates the loan, so simultaneous sessions cannot get around it.

## Phone numbers

Member phone numbers are stored as `+2567XXXXXXXX`. The web admin converts
whatever is typed (`0712 345 678`, `+256-712-345-678`, ...) to that format and
refuses invalid or duplicate numbers, and `firestore.rules` rejects any other
format. Records saved earlier as `0712345678`, `256712345678` or `712345678`
are still found; records saved with spaces or dashes must be corrected once.

## Webhook key

Africa's Talking cannot sign its callbacks, so the callback URL carries a
secret. Create it once:

```bash
npx firebase-tools functions:secrets:set USSD_WEBHOOK_SECRET
```

and register this callback URL in the Africa's Talking USSD dashboard:

```
https://us-central1-wallet-application-1bd18.cloudfunctions.net/ussdWebhook?key=<the secret>
```

Browsers can call the webhook only from `localhost` / `127.0.0.1` pages (the
simulator); the USSD gateway is a server and is not affected by this.

## Tests

```bash
cd functions
npm test
```

The tests run the real `ussd.js` against an in-memory Firestore and cover the
webhook key, phone formats, PIN setup, lockout and change, loans (including
simultaneous requests), deposits, balances, statements and screen length.
`firebase deploy` runs lint and the tests first.

`npm run test:emulator` runs an end-to-end check on the real Functions and
Firestore emulators, including `firestore.rules`. It needs Java, the
`USSD_WEBHOOK_SECRET` line in `functions/.secret.local`, and a one-time
emulator download. Browser (CORS) rules are tested by `npm test` instead,
because the emulator allows every origin.

`npm run test:standalone` runs the same end-to-end checks against
`standalone.js`, the version hosted on Vercel (Firestore emulator only).

`npm run demo` starts the emulators with two demo members, a fake Mobile Money
gateway and a relay on port 5055 for phones on the same Wi-Fi (used by the
Expo app's development-only "Test USSD" screen). Stop it with Ctrl+C.

## Local test with the simulator

1. Put the secrets in `functions/.secret.local`:

   ```
   USSD_WEBHOOK_SECRET=any-local-value
   USSD_MOMO_API_TOKEN=any-local-value
   ```

2. From the project root, run:

   ```bash
   npx firebase-tools emulators:start --only functions,firestore
   ```

3. In the Emulator UI (`http://127.0.0.1:4000`) add a `members` document with
   `name`, `memberNo`, `phone` (as `+2567XXXXXXXX`) and `loanLimit`.
4. Run the web app (`npm run dev` in `web/`), open `/ussd-simulator.html`,
   enter the webhook key and the member's phone number, and dial. The first
   session sets the USSD PIN; dial again to use the menu.

## Deposits without a Mobile Money provider (current setup)

While `USSD_MOMO_API_URL` is not set, menu option 2 is "Report a Deposit".
The member pays the SACCO the usual way (agent, the SACCO's Mobile Money
number, bank), then enters the amount and the transaction ID from the
payment message, confirms and enters their PIN. The deposit is saved as
`status: "pending"`, `paymentStatus: "reported"`, with the transaction ID in
`reference`. The web admin shows it as "Reported by member" with the
reference under the channel; an admin checks it against the SACCO's records
and clicks Confirm. A transaction ID can be reported only once, and a
reported deposit counts as savings only after it is confirmed.

## Mobile Money collection

To send a real collection request, configure `USSD_MOMO_API_URL` in the
Functions environment (for example in
`functions/.env.wallet-application-1bd18`) and set the token as a Firebase
secret:

```bash
npx firebase-tools functions:secrets:set USSD_MOMO_API_TOKEN
```

The configured HTTPS gateway must accept a JSON `POST` with `phoneNumber`,
`amount`, `currency`, `reference`, and `metadata`, and return a successful
HTTP status. The API token is sent in the Authorization header. Without these
values, requests are still recorded but marked `paymentStatus: "failed"`; the
web admin shows them as "Prompt failed" and will not confirm them.

Deposits whose prompt was sent show as "Awaiting payment" until an admin
confirms them. Confirming them automatically needs a payment callback from
your Mobile Money provider, which is not built yet.

Set `SACCO_NAME` to change the menu heading. `USSD_LOAN_ANNUAL_RATE` controls
the annual interest rate attached to a USSD loan application (defaults to
12). After configuration, deploy with:

```bash
npx firebase-tools deploy --only functions,firestore:rules
```

## Free hosting on Vercel (current setup)

Cloud Functions need Firebase's paid Blaze plan, so the webhook runs on
Vercel's free Hobby plan while the Firebase project stays on the free Spark
plan. `standalone.js` serves the same handler as the Cloud Function;
`api/ussd.js` is the Vercel entry point. Live callback URL for Africa's
Talking:

```
https://imara-ussd.vercel.app/api/ussd?key=<USSD_WEBHOOK_SECRET>
```

Vercel project `imara-ussd`, Production environment variables:

| Variable | Value |
| --- | --- |
| `FIREBASE_SERVICE_ACCOUNT` | The service account key JSON (Firebase console, Project settings, Service accounts, Generate new private key) |
| `USSD_WEBHOOK_SECRET` | The `?key=` value in the callback URL |
| `USSD_ALLOWED_ORIGINS` | Pages allowed to call it from a browser, comma separated (the admin site's USSD simulator) |
| `USSD_MOMO_API_URL`, `USSD_MOMO_API_TOKEN` | Mobile Money gateway, once there is one |

Deploy from this folder (`.vercelignore` keeps secrets and tests out):

```bash
npx vercel deploy --prod
```

`node standalone.js` also runs it as a plain server on `PORT` (default 8080)
for any other host. To move to Cloud Functions instead, upgrade to Blaze and
deploy `ussdWebhook` as described above; the code is the same.
