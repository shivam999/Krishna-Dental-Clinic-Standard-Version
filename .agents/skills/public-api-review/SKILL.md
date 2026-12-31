---
name: public-api-review
description: Discover and assess public APIs for a website or app, and recommend only integrations that fit the product, privacy needs, and operating constraints.
---

# Public API Review

Use this skill when a project needs candidate public APIs or an existing API integration reviewed. The supplied `public-apis-master.zip` is a partial source archive: it contains contribution guidance and validation scripts, but not the catalog README. Do not claim candidates came from that absent catalog. The archive’s useful selection principles are to require real documentation, reject marketing-only listings, classify auth/HTTPS/CORS accurately, and verify links rather than trusting a directory entry.

## Workflow

1. Read the project’s architecture, existing integrations, runtime targets, privacy constraints, and environment variable conventions before proposing an API.
2. Start from a concrete user or operational problem. Prefer existing project capabilities and low-maintenance options when they already solve it.
3. Research a small set of candidates using current official documentation and pricing/terms pages. Record the direct documentation URL and date checked. Treat community catalogs as discovery leads only.
4. For each candidate, verify: operator and purpose; documented endpoints; auth and key handling; HTTPS; browser CORS versus server-side use; free tier and quotas; terms and data retention; uptime/deprecation signals; and whether patient or other sensitive data would leave the clinic.
5. For healthcare workflows, minimize data sent. Do not send patient identifiers, appointment details, clinical data, or contact information to a public API unless the project owner has explicitly approved the service and its privacy/legal basis. Prefer server-side calls for secret-bearing APIs. Never put secret keys in client code.
6. Recommend an integration only when it solves a demonstrated need and its cost, privacy, and support burden are acceptable. State key, quota, consent, and fallback requirements. Do not add unrelated APIs or dependencies.
7. If implementation is requested, follow the project’s existing provider, error-handling, environment, logging, and test patterns. Keep external calls bounded and fail safely. Add only the smallest integration surface needed.
8. Verify the result with the relevant checks and report what was confirmed, what remains unverified, and any setup needed from the owner. Never describe an API as free, secure, or production-ready based only on a directory listing.

## Output

Keep findings concise. Separate viable candidates from rejected options, give the reason for each, and link to first-party docs. For clinic projects, default to a short shortlist (up to three) and avoid exhaustive catalog scans.
