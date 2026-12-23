# Auth schema diagram

**Generated from `apps/api/src/modules/auth/persistence/schema.ts`. Do not edit by hand.** Regenerate it with `pnpm --filter @certlab/api db:diagram` after a schema change; `pnpm test` fails while this page is out of date. See [api.md, Database](api.md#database).

Keys: `PK` primary, `FK` foreign, `UK` unique. Each relationship names its columns and its `ON DELETE` rule.

```mermaid
erDiagram
  account {
    text id PK "not null"
    text account_id "not null"
    text provider_id "not null"
    text user_id FK "not null"
    text access_token
    text refresh_token
    text id_token
    timestamp access_token_expires_at
    timestamp refresh_token_expires_at
    text scope
    text password
    timestamp created_at "not null"
    timestamp updated_at "not null"
  }
  rate_limit {
    text id PK "not null"
    text key UK "not null"
    integer count "not null"
    bigint last_request "not null"
  }
  session {
    text id PK "not null"
    timestamp expires_at "not null"
    text token UK "not null"
    timestamp created_at "not null"
    timestamp updated_at "not null"
    text ip_address
    text user_agent
    text user_id FK "not null"
  }
  stage_invite {
    uuid id PK "not null"
    text email "not null"
    text token_hash UK "not null"
    timestamp_with_time_zone expires_at "not null"
    timestamp_with_time_zone consumed_at
    timestamp_with_time_zone created_at "not null"
  }
  user {
    text id PK "not null"
    text name "not null"
    text email UK "not null"
    boolean email_verified "not null"
    text image
    timestamp created_at "not null"
    timestamp updated_at "not null"
  }
  verification {
    text id PK "not null"
    text identifier "not null"
    text value "not null"
    timestamp expires_at "not null"
    timestamp created_at "not null"
    timestamp updated_at "not null"
  }
  user ||--o{ account : "user_id to id, on delete cascade"
  user ||--o{ session : "user_id to id, on delete cascade"
```
