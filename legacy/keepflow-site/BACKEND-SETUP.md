# KeepFlow backend setup

This static website uses Supabase only for the waitlist. No secret/server-side credentials are stored in this repo.

## Supabase project

- URL: `https://tppsxyfsovlawijtnbeq.supabase.co`
- Publishable key is embedded in the public pages as previously requested.
- Table name in client code: `public.waitlist`

## Required table

Run this in the Supabase SQL editor only after confirming you are in the correct project:

```sql
create table if not exists public.waitlist (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  source text,
  page text,
  created_at timestamptz not null default now()
);

alter table public.waitlist enable row level security;

-- Allow anonymous visitors to insert their own email only.
create policy "anon_insert_waitlist"
  on public.waitlist
  for insert
  to anon
  with check (true);

-- Do NOT give anon select/update/delete.
```

If the table already exists with different columns, do not drop it. Add columns with `alter table ... add column if not exists` and preserve existing data.

## Test after setup

1. Open `https://keepflow.in/#waitlist` and `https://keepflow.in/download`.
2. Submit a valid email.
3. Duplicate submission should show a graceful message.
4. In Supabase Table Editor, confirm a row was inserted with the correct `source` value.

## Analytics events

The pages push these `dataLayer` events only (no email or personal data):

- `waitlist_form_start`
- `waitlist_form_submit`
- `waitlist_form_success`
- `waitlist_form_error`
- `cta_click`
- `download_click`

These events are available in GTM. To send them to GA4, create GA4 Event tags in `GTM-W465H4F7` with matching triggers. Do not add email addresses, names or form contents as event parameters.

## Security notes

- Never put a Supabase service-role key in this repo or in client-side JavaScript.
- Keep RLS enabled and restrict anon access to insert only.
- Contact/interaction data should remain in Supabase, not in analytics events.
