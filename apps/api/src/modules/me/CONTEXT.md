# apps/api/src/modules/me/

`GET /v1/me`, the minimal protected route: it returns the user id of a valid session ([docs/auth-contract.md](../../../../../docs/auth-contract.md#session-check)). Mounted only with `AUTH_ENABLED=true`.
