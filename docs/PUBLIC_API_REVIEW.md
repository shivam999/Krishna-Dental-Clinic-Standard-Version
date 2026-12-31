# Public API Review — 2026-12-29

## Source and method

The supplied `public-apis-master.zip` is a partial source archive. It contains contribution guidance and link/format validation scripts, but not the catalog README. Its useful principles were applied: use a catalog as discovery only, check first-party documentation, verify HTTPS/auth/CORS and terms, reject marketing-only entries, and avoid integrating an API without a concrete need. No source code was copied from the archive.

## Clinic finding

The clinic already has the external services needed for its current user flows:

- **Google Maps Platform** — client-side map, place search, and route features, with a plain Google Maps fallback when the optional key is absent.
- **Meta WhatsApp Cloud API / Twilio WhatsApp** — optional server-side patient confirmations and clinic notifications.
- **Resend** — optional server-side clinic email notifications.

No additional public API is recommended now. A holiday, weather, review, or general data API would add another dependency, data processor, or availability failure without a demonstrated clinic requirement. Appointment booking and clinic scheduling remain locally handled by the application.

## Change made

The WhatsApp Cloud integration defaulted to Meta Graph API `v21.0`, which Meta lists as expiring January 21, 2027. The current Meta Platform Versioning page identifies `v27.0` as the latest Graph API version. The runtime default and current setup/runbook documentation now use `v27.0`. The API version remains configurable with `WHATSAPP_API_VERSION`.

## Operator checks before production use

- Restrict the browser Maps key to the clinic’s actual HTTPS referrers and only the Maps APIs used by the app. The project configuration is visible in source; the Google Cloud Console restrictions and billing/quota caps could not be verified locally.
- Keep Meta, Twilio, and Resend credentials server-side. Use a clinic-owned account and verify business messaging, sender/domain, patient consent, retention, and provider terms before enabling them.
- A live message was not sent: production provider credentials and consented test recipients are not present in the local project. Validate a test recipient and delivery status in each provider’s sandbox/dashboard before enabling notifications in production.

## First-party references

- Meta Graph API versions and expiration dates: https://developers.facebook.com/docs/graph-api/changelog/versions
- Meta platform versioning: https://developers.facebook.com/docs/graph-api/guides/versioning/
- Google Maps API key setup and restrictions: https://developers.google.com/maps/documentation/javascript/get-api-key
- Google Maps Platform security best practices: https://developers.google.com/maps/api-security-best-practices
